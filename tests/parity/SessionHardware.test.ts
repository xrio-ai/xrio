// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio-dev/driver"
import { Duration, Effect, Schema } from "effect"
import { createServer, type IncomingHttpHeaders } from "node:http"
import { laptopPhysicalMemory, linuxHeapLimit } from "../persona/MeasuredLinux.ts"
import { windowsSession } from "../persona/Sessions.ts"
import { openRegularPage } from "../RegularPage.ts"
import { browserExitBound, launch } from "./Launch.ts"
import { listen } from "./Server.ts"
import { personasHere, skipUnless, withoutPersonas } from "./Skips.ts"

const HardwareReading = Schema.Struct({
  concurrency: Schema.Finite,
  memory: Schema.NullOr(Schema.Finite),
  tier: Schema.NullOr(Schema.Finite),
  heapLimit: Schema.NullOr(Schema.Finite),
  allocation: Schema.Finite,
  descriptors: Schema.Array(Schema.Boolean)
})
const scopes = ["page", "frame", "dedicatedWorker", "sharedWorker", "serviceWorker", "popup"] as const
const windowScopes = ["page", "frame", "popup"] as const
const memoryBuckets = [2, 4, 8, 16, 32] as const
const MemoryBucket = Schema.Literals(memoryBuckets)
const heapLimits = {
  2: 1124073472,
  4: 2248146944,
  8: 4395630592,
  16: 4395630592,
  32: 4395630592
} as const
const Report = Schema.Struct({
  page: HardwareReading,
  frame: HardwareReading,
  dedicatedWorker: HardwareReading,
  sharedWorker: HardwareReading,
  serviceWorker: HardwareReading,
  popup: HardwareReading
})

// Exercise native allocation in every isolate while keeping the fixture small.
const probe = `function readHardware() {
  const bytes = new Uint8Array(4 * 1024 * 1024);
  bytes[0] = 17; bytes[bytes.length - 1] = 25;
  const objects = Array.from({length: 4096}, (_, index) => ({index, value: index + 1}));
  function descriptor(name) {
    for (let value = navigator; value; value = Object.getPrototypeOf(value)) {
      const property = Object.getOwnPropertyDescriptor(value, name);
      if (property) return typeof property.get === "function" && property.enumerable && property.configurable;
    }
    return false;
  }
  return {
    concurrency: navigator.hardwareConcurrency,
    memory: navigator.deviceMemory ?? null,
    tier: navigator.cpuPerformance ?? null,
    heapLimit: performance.memory?.jsHeapSizeLimit ?? null,
    allocation: bytes[0] + bytes[bytes.length - 1] + objects[4095].value,
    descriptors: [descriptor("hardwareConcurrency"), descriptor("deviceMemory"), descriptor("cpuPerformance")]
  };
}`

const serve = Effect.fn("SessionHardware.serve")(function*() {
  const server = createServer()
  const headers = new Map<string, IncomingHttpHeaders>()
  const port = yield* listen(server)
  const frameUrl = `http://localhost:${port}/frame`
  const pages: Readonly<Record<string, readonly [string, string]>> = {
    "/": [
      "text/html",
      `<!doctype html><script>${probe}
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
  const dedicatedWorkerRead = new Promise(resolve => {
    const worker = new Worker("/dedicated.js");
    worker.onmessage = event => { worker.terminate(); resolve(event.data); };
  });
  const sharedWorkerRead = new Promise(resolve => {
    const worker = new SharedWorker("/shared.js");
    worker.port.onmessage = event => { worker.port.close(); resolve(event.data); };
    worker.port.start();
  });
  const serviceWorkerRead = navigator.serviceWorker.register("/service.js").then(async () => {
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
    frameRead, dedicatedWorkerRead, sharedWorkerRead, serviceWorkerRead, popupRead
  ]);
  return { page: readHardware(), frame: frameResult, dedicatedWorker, sharedWorker, serviceWorker, popup: popupResult };
};</script><body>`
    ],
    "/frame": ["text/html", `<!doctype html><script>${probe}parent.postMessage(readHardware(), "*");</script>`],
    "/popup": [
      "text/html",
      `<!doctype html><script>${probe}opener.postMessage(readHardware(), location.origin);</script>`
    ],
    "/hints": ["application/json", "{}"],
    "/next": ["text/html", `<!doctype html><script>${probe}</script><body>`],
    "/dedicated.js": ["text/javascript", `${probe}postMessage(readHardware());`],
    "/shared.js": ["text/javascript", `${probe}onconnect = event => event.ports[0].postMessage(readHardware());`],
    "/service.js": ["text/javascript", `${probe}onmessage = event => event.ports[0].postMessage(readHardware());`]
  }
  server.on("request", (request, response) => {
    const page = pages[new URL(request.url ?? "/", `http://127.0.0.1:${port}`).pathname]
    if (page === undefined) {
      response.writeHead(404).end()
      return
    }
    headers.set(request.url ?? "", request.headers)
    response.writeHead(200, {
      "content-type": page[0],
      "cache-control": "no-store",
      "accept-ch": "Sec-CH-Device-Memory, Device-Memory"
    }).end(page[1])
  })
  return { url: `http://127.0.0.1:${port}/`, frameUrl, headers }
})

const readPage = Effect.fn("SessionHardware.readPage")(function*(page: Page.Page) {
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression: "window.readScopes()",
    awaitPromise: true,
    returnByValue: true,
    userGesture: true
  }, { timeout: Duration.seconds(15) })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  return yield* Schema.decodeUnknownEffect(Report)(evaluation.result.value)
})

const readPageHardware = Effect.fn("SessionHardware.readPageHardware")(function*(page: Page.Page) {
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression: "readHardware()",
    returnByValue: true
  })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  return yield* Schema.decodeUnknownEffect(HardwareReading)(evaluation.result.value)
})

const readContext = Effect.fn("SessionHardware.readContext")(function*(
  context: BrowserContext.BrowserContext,
  site: { readonly url: string; readonly frameUrl: string }
) {
  const page = yield* Page.open(context)
  yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
  const report = yield* readPage(page)
  const { targetInfos } = yield* context.connection.send("Target.getTargets", {})
  assert.lengthOf(
    targetInfos.filter((target) =>
      target.type === "iframe" && target.url === site.frameUrl && target.browserContextId === context.id
    ),
    1,
    "the cross-site frame is a separate target in this context"
  )
  return report
}, Effect.scoped)

layer(NodeServices.layer, { excludeTestServices: true })("Session hardware", (it) => {
  // These stock-Chrome controls independently pin the heap constants below
  // through real V8 configuration, without relying on our memory switch.
  for (
    const { old, semi, limit } of [
      { old: 1024, semi: 16, limit: 1124073472 },
      { old: 2048, semi: 32, limit: 2248146944 },
      { old: 4096, semi: 32, limit: 4395630592 }
    ]
  ) {
    it.effect(`ordinary V8 sizing ${old}/${semi} configures the actual heap`, () =>
      Effect.gen(function*() {
        const connection = yield* launch([
          "--enable-precise-memory-info",
          `--js-flags=--max-old-space-size=${old} --max-semi-space-size=${semi}`
        ])
        const site = yield* serve()
        const page = yield* openRegularPage(connection, site.url)
        const report = yield* readPageHardware(page)
        assert.strictEqual(report.heapLimit, limit)
        assert.strictEqual(report.allocation, 4138)
      }).pipe(Effect.scoped))
  }

  for (
    const { name, hardware, reason } of [
      {
        name: "more cores than the host",
        hardware: { concurrency: 4096, deviceMemory: 2 },
        reason: "hardware/concurrency: exceeds the host's available processors"
      },
      {
        name: "an unavailable memory API",
        hardware: { concurrency: 1, deviceMemory: null },
        reason: "hardware/deviceMemory: an unavailable API cannot be presented"
      },
      {
        name: "an unavailable CPU API",
        hardware: { concurrency: 1, deviceMemory: 2, cpuPerformance: null },
        reason: "hardware/cpuPerformance: an unavailable API cannot be presented"
      },
      {
        // 6 GiB is as near 4 GiB as 8 GiB, and Chrome then takes the lower.
        name: "reported memory that Chrome rounds to another bucket",
        hardware: { concurrency: 1, deviceMemory: 8, physicalMemory: 6_442_450_944 },
        reason: "hardware/physicalMemory: Chrome rounds it to another deviceMemory"
      }
    ]
  ) {
    it.effect(`refuses ${name} before creating a context`, (test) =>
      Effect.gen(function*() {
        skipUnless(test, personasHere, withoutPersonas)
        const connection = yield* launch()
        const { product } = yield* connection.send("Browser.getVersion", {})
        const { persona } = windowsSession(product.slice(product.indexOf("/") + 1))
        const before = yield* connection.send("Target.getBrowserContexts", {})
        const error = yield* connection.send("Xrio.createSessionContext", {
          persona: { ...persona, hardware }
        }).pipe(Effect.flip)
        assert.strictEqual(error.message, reason)
        assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before)
      }).pipe(Effect.scoped))
  }

  for (
    const { name, switches, requestSettings, field } of [
      {
        name: "an explicit V8 heap size",
        switches: ["--js-flags=--max-old-space-size=256"],
        requestSettings: Browser.requestSettings,
        field: "hardware/deviceMemory"
      },
      {
        name: "an unmeasured custom V8 configuration",
        switches: ["--js-flags=--expose-gc"],
        requestSettings: Browser.requestSettings,
        field: "hardware/deviceMemory"
      },
      {
        name: "a V8 feature override",
        switches: [],
        requestSettings: {
          ...Browser.requestSettings,
          enabledFeatures: [...Browser.requestSettings.enabledFeatures, "V8Flag_max_old_space_size:V8FlagParam/256"]
        },
        field: "hardware/deviceMemory"
      },
      {
        name: "low-end memory",
        switches: ["--enable-low-end-device-mode"],
        requestSettings: Browser.requestSettings,
        field: "hardware/deviceMemory"
      },
      {
        name: "a CPU API disabled before another feature switch",
        switches: ["--disable-blink-features=CpuPerformance", "--disable-blink-features=ScriptedSpeechRecognition"],
        requestSettings: Browser.requestSettings,
        field: "hardware/cpuPerformance"
      },
      {
        name: "a disabled CPU API",
        switches: ["--disable-blink-features=CpuPerformance"],
        requestSettings: Browser.requestSettings,
        field: "hardware/cpuPerformance"
      }
    ]
  ) {
    it.effect(`refuses ${name} without changing regular pages or creating a context`, (test) =>
      Effect.gen(function*() {
        skipUnless(test, personasHere, withoutPersonas)
        const connection = yield* launch(["--enable-precise-memory-info", ...switches], undefined, {}, requestSettings)
        const { product } = yield* connection.send("Browser.getVersion", {})
        const { persona } = windowsSession(product.slice(product.indexOf("/") + 1))
        const site = yield* serve()
        const regular = yield* openRegularPage(connection, site.url)
        const before = yield* readPageHardware(regular)
        if (field === "hardware/cpuPerformance") assert.isNull(before.tier)
        if (name === "low-end memory") {
          assert.strictEqual(before.memory, 2)
          assert.strictEqual(before.heapLimit, 271581184)
        }
        const contexts = yield* connection.send("Target.getBrowserContexts", {})
        const error = yield* connection.send("Xrio.createSessionContext", {
          persona: { ...persona, hardware: { concurrency: 1, deviceMemory: 2, cpuPerformance: 2 } }
        }).pipe(Effect.flip)
        assert.include(error.message, field)
        if (name === "low-end memory") assert.include(error.message, "low-end simulation")
        if (name !== "low-end memory" && field !== "hardware/cpuPerformance") {
          assert.include(error.message, "the browser's custom V8 settings are unsupported")
        }
        assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), contexts)
        assert.deepStrictEqual(yield* readPageHardware(regular), before)
      }).pipe(Effect.scoped))
  }

  it.effect("the host's own memory bucket is admitted", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch()
      const site = yield* serve()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const { persona } = windowsSession(product.slice(product.indexOf("/") + 1))
      const regular = yield* openRegularPage(connection, site.url)
      const native = yield* readPageHardware(regular)
      const memory = yield* Schema.decodeUnknownEffect(MemoryBucket)(native.memory)
      const context = yield* BrowserContext.make(connection, {
        session: {
          persona: { ...persona, hardware: { concurrency: 1, deviceMemory: memory } }
        }
      })
      const page = yield* Page.open(context)
      yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
      assert.strictEqual((yield* readPageHardware(page)).memory, memory)
    }).pipe(Effect.scoped))

  it.effect("a Session's reported memory sizes its heap as on its device, and another Session's stays representative", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch(["--enable-precise-memory-info"])
      const site = yield* serve()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const { persona } = windowsSession(product.slice(product.indexOf("/") + 1))
      const regular = yield* openRegularPage(connection, site.url)
      const before = yield* readPageHardware(regular)
      if ((before.memory ?? 0) < 8) test.skip("the host's memory bucket is below 8 GiB")
      const readSession = (memory: { readonly physicalMemory?: number }) =>
        BrowserContext.make(connection, {
          session: { persona: { ...persona, hardware: { concurrency: 1, deviceMemory: 8, ...memory } } }
        }).pipe(Effect.flatMap((context) => readContext(context, site)))
      const reported = yield* readSession({ physicalMemory: laptopPhysicalMemory })
      // A second Session in the same browser, without a reported amount, keeps
      // the heap of a representative 8 GiB while the first is open.
      const representative = yield* readSession({})
      for (
        const [name, report, heapLimit] of [
          ["reported", reported, linuxHeapLimit],
          ["representative", representative, heapLimits[8]]
        ] as const
      ) {
        for (const scope of scopes) assert.strictEqual(report[scope].memory, 8, `${name} ${scope}`)
        for (const scope of windowScopes) {
          assert.strictEqual(report[scope].heapLimit, heapLimit, `${name} ${scope}`)
        }
      }
      assert.deepStrictEqual(yield* readPageHardware(regular), before, "regular profile keeps its native hardware")
    }).pipe(Effect.scoped))

  it.effect("refuses memory above the host bucket before creating a context", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch()
      const site = yield* serve()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const { persona } = windowsSession(product.slice(product.indexOf("/") + 1))
      const regular = yield* openRegularPage(connection, site.url)
      const native = yield* readPageHardware(regular)
      const memory = memoryBuckets.find((bucket) => bucket > (native.memory ?? 0))
      if (memory === undefined) test.skip("the host already reports the maximum schema bucket")
      const before = yield* connection.send("Target.getBrowserContexts", {})
      const error = yield* connection.send("Xrio.createSessionContext", {
        persona: { ...persona, hardware: { concurrency: 1, deviceMemory: memory } }
      }).pipe(Effect.flip)
      assert.include(error.message, "hardware/deviceMemory: exceeds the host's native memory bucket")
      assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before)
      assert.deepStrictEqual(yield* readPageHardware(regular), native)
    }).pipe(Effect.scoped))

  it.effect("an unrelated feature name does not disable an assigned CPU tier", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch(["--disable-blink-features=UnrelatedCpuPerformance"])
      const site = yield* serve()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const { persona } = windowsSession(product.slice(product.indexOf("/") + 1))
      const context = yield* BrowserContext.make(connection, {
        session: { persona: { ...persona, hardware: { concurrency: 1, deviceMemory: 2, cpuPerformance: 2 } } }
      })
      const page = yield* Page.open(context)
      yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
      assert.strictEqual((yield* readPageHardware(page)).tier, 2)
    }).pipe(Effect.scoped))

  it.effect("ordinary browser memory ignores the renderer-only memory argument", () =>
    Effect.gen(function*() {
      const connection = yield* launch(["--session-memory=2"])
      const site = yield* serve()
      const page = yield* openRegularPage(connection, site.url)
      const native = yield* readPageHardware(page)
      const evaluation = yield* page.send("Runtime.evaluate", {
        expression: "fetch(\"/hints?id=ordinary\").then(response => response.json())",
        awaitPromise: true
      })
      assert.isUndefined(evaluation.exceptionDetails)
      yield* Page.navigate(page, new URL("/next?id=ordinary", site.url).href, { maxWait: "15 seconds" })
      for (const url of ["/hints?id=ordinary", "/next?id=ordinary"]) {
        const headers = site.headers.get(url)
        assert.isDefined(headers)
        assert.strictEqual(headers["sec-ch-device-memory"], String(native.memory))
        assert.strictEqual(headers["device-memory"], String(native.memory))
      }
    }).pipe(Effect.scoped))

  it.effect("renderer and navigation memory hints belong to the Session", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch()
      const site = yield* serve()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const { persona } = windowsSession(product.slice(product.indexOf("/") + 1))
      const regular = yield* openRegularPage(connection, site.url)
      const native = yield* readPageHardware(regular)
      const readHints = Effect.fn("SessionHardware.readHints")(function*(page: Page.Page, id: string) {
        yield* Page.navigate(page, `${site.url}?id=${id}`, { maxWait: "15 seconds" })
        const evaluation = yield* page.send("Runtime.evaluate", {
          expression: `fetch("/hints?id=${id}").then(response => response.json())`,
          awaitPromise: true
        })
        assert.isUndefined(evaluation.exceptionDetails)
        yield* Page.navigate(page, new URL(`/next?id=${id}`, site.url).href, { maxWait: "15 seconds" })
        return [site.headers.get(`/hints?id=${id}`), site.headers.get(`/next?id=${id}`)]
      })
      const regularBefore = yield* readHints(regular, "regular-before")
      for (const memory of memoryBuckets.filter((bucket) => bucket <= (native.memory ?? 0))) {
        const context = yield* BrowserContext.make(connection, {
          session: {
            persona: { ...persona, hardware: { concurrency: 1, deviceMemory: memory } }
          }
        })
        const page = yield* Page.open(context)
        for (const headers of yield* readHints(page, `memory-${memory}`)) {
          assert.isDefined(headers)
          assert.strictEqual(headers["sec-ch-device-memory"], String(memory))
          assert.strictEqual(headers["device-memory"], String(memory))
        }
      }
      const regularAfter = yield* readHints(regular, "regular-after")
      for (let index = 0; index < regularBefore.length; index++) {
        for (const name of ["sec-ch-device-memory", "device-memory"]) {
          assert.isDefined(regularBefore[index]![name])
          assert.strictEqual(regularAfter[index]![name], regularBefore[index]![name])
        }
      }
    }).pipe(Effect.scoped))

  it.effect("clearing CPU and detaching core overrides restore assigned values", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch()
      const site = yield* serve()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const { persona } = windowsSession(product.slice(product.indexOf("/") + 1))
      const regular = yield* openRegularPage(connection, site.url)
      const regularBefore = yield* readPageHardware(regular)
      const memory = yield* Schema.decodeUnknownEffect(MemoryBucket)(regularBefore.memory)
      const context = yield* BrowserContext.make(connection, {
        session: {
          persona: {
            ...persona,
            hardware: { concurrency: Math.min(8, regularBefore.concurrency), deviceMemory: memory, cpuPerformance: 2 }
          }
        }
      })
      const page = yield* Page.open(context)
      yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
      const before = yield* readPageHardware(page)
      const peer = yield* Page.open(
        yield* BrowserContext.make(connection, {
          session: {
            persona: { ...persona, hardware: { concurrency: 1, deviceMemory: 2, cpuPerformance: 1 } }
          }
        })
      )
      yield* Page.navigate(peer, site.url, { maxWait: "15 seconds" })
      const peerBefore = yield* readPageHardware(peer)
      yield* page.send("Emulation.setCPUPerformanceOverride", { performanceTier: "ultra" })
      assert.deepStrictEqual(yield* readPageHardware(page), { ...before, tier: 4 })
      yield* page.send("Emulation.setCPUPerformanceOverride", {})
      assert.deepStrictEqual(yield* readPageHardware(page), before)
      const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId: page.targetId, flatten: true })
      const temporary = connection.attached(sessionId)
      yield* temporary.send("Emulation.setHardwareConcurrencyOverride", { hardwareConcurrency: 6 })
      yield* temporary.send("Emulation.setCPUPerformanceOverride", { performanceTier: "ultra" })
      assert.deepStrictEqual(yield* readPageHardware(page), { ...before, concurrency: 6, tier: 4 })
      yield* connection.send("Target.detachFromTarget", { sessionId })
      assert.deepStrictEqual(yield* readPageHardware(page), before)
      assert.deepStrictEqual(yield* readPageHardware(peer), peerBefore)
      assert.deepStrictEqual(yield* readPageHardware(regular), regularBefore)
    }).pipe(Effect.scoped))

  it.effect("native cores, memory, tiers and allocations stay independent across all scopes", (test) =>
    Effect.gen(function*() {
      skipUnless(test, personasHere, withoutPersonas)
      const connection = yield* launch(["--enable-precise-memory-info"])
      const site = yield* serve()
      const { product } = yield* connection.send("Browser.getVersion", {})
      const base = windowsSession(product.slice(product.indexOf("/") + 1))
      const regular = yield* openRegularPage(connection, site.url)
      const before = yield* readPageHardware(regular)
      const memory = yield* Schema.decodeUnknownEffect(MemoryBucket)(before.memory)
      const variants = ([
        { concurrency: 1, deviceMemory: 2, cpuPerformance: 0 },
        { concurrency: 2, deviceMemory: 4, cpuPerformance: 1 },
        { concurrency: 4, deviceMemory: 8, cpuPerformance: 2 },
        { concurrency: 6, deviceMemory: 16, cpuPerformance: 3 },
        { concurrency: 8, deviceMemory: 32, cpuPerformance: 4 }
      ] as const).map(({ concurrency, deviceMemory, cpuPerformance }) => ({
        cpuPerformance,
        concurrency: Math.min(concurrency, before.concurrency),
        deviceMemory: deviceMemory <= memory ? deviceMemory : memory
      }))
      const contexts = yield* Effect.forEach(
        variants,
        (hardware) =>
          BrowserContext.make(connection, {
            session: { persona: { ...base.persona, hardware } }
          })
      )
      const reports = yield* Effect.all(contexts.map((context) => readContext(context, site)), { concurrency: 2 })
      for (let index = 0; index < reports.length; index++) {
        const hardware = variants[index]!
        const report = reports[index]!
        for (const scope of scopes) {
          assert.strictEqual(report[scope].concurrency, hardware.concurrency, scope)
          assert.strictEqual(report[scope].memory, hardware.deviceMemory, scope)
          assert.strictEqual(report[scope].allocation, 4138, scope)
          assert.deepStrictEqual(report[scope].descriptors.slice(0, 2), [true, true], scope)
        }
        for (const scope of windowScopes) {
          assert.strictEqual(report[scope].tier, hardware.cpuPerformance, scope)
          assert.isTrue(report[scope].descriptors[2], scope)
          assert.strictEqual(
            report[scope].heapLimit,
            heapLimits[hardware.deviceMemory],
            scope
          )
        }
        for (const scope of ["dedicatedWorker", "sharedWorker", "serviceWorker"] as const) {
          assert.isNull(report[scope].tier, scope)
          assert.isNull(report[scope].heapLimit, scope)
          assert.isFalse(report[scope].descriptors[2], scope)
        }
      }
      if (variants[0]!.deviceMemory < variants[1]!.deviceMemory) {
        assert.isBelow(reports[0]!.page.heapLimit!, reports[1]!.page.heapLimit!)
      }
      assert.deepStrictEqual(yield* readPageHardware(regular), before, "regular profile keeps its native hardware")
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
    }).pipe(Effect.scoped))
})
