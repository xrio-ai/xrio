// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio-dev/driver"
import { Duration, Effect, Schema } from "effect"
import { createServer } from "node:http"
import { openRegularPage } from "../RegularPage.ts"
import { browserExitBound, launch } from "./Launch.ts"
import { listen } from "./Server.ts"
import { sessionForms } from "./SessionForms.ts"
import { withoutTzVariable, withTzVariable } from "./Skips.ts"

const DateReading = Schema.Struct({
  timezone: Schema.String,
  offsets: Schema.Array(Schema.Finite),
  midnight: Schema.String,
  strings: Schema.Array(Schema.String),
  formatted: Schema.Array(Schema.String),
  explicitUtc: Schema.String
})
// Native Intl retains Asia/Calcutta rather than renaming it to Asia/Kolkata.
const fixedZones = [
  { timezone: "Asia/Calcutta", offset: -330, midnight: "2024-12-31T18:30:00.000Z" },
  { timezone: "Etc/GMT+5", offset: 300, midnight: "2025-01-01T05:00:00.000Z" },
  { timezone: "UTC", offset: 0, midnight: "2025-01-01T00:00:00.000Z" }
] as const
const scopes = ["page", "frame", "dedicatedWorker", "sharedWorker", "serviceWorker", "popup"] as const
const Report = Schema.Struct({
  page: DateReading,
  frame: DateReading,
  dedicatedWorker: DateReading,
  sharedWorker: DateReading,
  serviceWorker: DateReading,
  popup: DateReading
})

// Fixed instants straddle New York's and Berlin's 2025 spring transitions.
const probe = `function readDates() {
  const dates = ["2025-01-01T12:00:00Z", "2025-07-01T12:00:00Z",
    "2025-03-09T06:59:59Z", "2025-03-09T07:00:00Z",
    "2025-03-30T00:59:59Z", "2025-03-30T01:00:00Z"].map(value => new Date(value));
  const formatter = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "long", hourCycle: "h23" });
  return {
    timezone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
    offsets: dates.map(date => date.getTimezoneOffset()),
    midnight: new Date(2025, 0, 1).toISOString(),
    strings: dates.map(date => date.toString()),
    formatted: dates.map(date => formatter.format(date)),
    explicitUtc: new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "2-digit", hourCycle: "h23" }).format(dates[0])
  };
}`

const serve = Effect.fn("SessionTimezone.serve")(function*() {
  const server = createServer()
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
  return { page: readDates(), frame: frameResult, dedicatedWorker, sharedWorker, serviceWorker, popup: popupResult };
};</script><body>`
    ],
    "/frame": ["text/html", `<!doctype html><script>${probe}parent.postMessage(readDates(), "*");</script>`],
    "/popup": [
      "text/html",
      `<!doctype html><script>${probe}opener.postMessage(readDates(), location.origin);</script>`
    ],
    "/dedicated.js": ["text/javascript", `${probe}postMessage(readDates());`],
    "/shared.js": ["text/javascript", `${probe}onconnect = event => event.ports[0].postMessage(readDates());`],
    "/service.js": ["text/javascript", `${probe}onmessage = event => event.ports[0].postMessage(readDates());`]
  }
  server.on("request", (request, response) => {
    const page = pages[request.url ?? ""]
    if (page === undefined) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { "content-type": page[0], "cache-control": "no-store" }).end(page[1])
  })
  return { url: `http://127.0.0.1:${port}/`, frameUrl }
})

const readPage = Effect.fn("SessionTimezone.readPage")(function*(page: Page.Page) {
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression: "window.readScopes()",
    awaitPromise: true,
    returnByValue: true,
    userGesture: true
    // On a hosted two-core Windows runner a read ran past 15 seconds while
    // another file's browser ran beside it.
  }, { timeout: Duration.seconds(process.platform === "win32" ? 45 : 15) })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  return yield* Schema.decodeUnknownEffect(Report)(evaluation.result.value)
})

const readPageDates = Effect.fn("SessionTimezone.readPageDates")(function*(page: Page.Page) {
  const evaluation = yield* page.send("Runtime.evaluate", {
    expression: "readDates()",
    returnByValue: true
  })
  assert.isUndefined(evaluation.exceptionDetails, evaluation.exceptionDetails?.exception?.description)
  return yield* Schema.decodeUnknownEffect(DateReading)(evaluation.result.value)
})

const readContext = Effect.fn("SessionTimezone.readContext")(function*(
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

const assertNewYork = (report: typeof Report.Type) => {
  for (const scope of scopes) {
    const reading = report[scope]
    assert.strictEqual(reading.timezone, "America/New_York", scope)
    assert.deepStrictEqual(reading.offsets, [300, 240, 300, 240, 240, 240], scope)
    assert.strictEqual(reading.midnight, "2025-01-01T05:00:00.000Z", scope)
    // Date's own string names the zone in the page's language, so it is held
    // by its offset alone, and the zone's names by the en-US formatter.
    assert.include(reading.strings[0]!, "GMT-0500", scope)
    assert.include(reading.strings[1]!, "GMT-0400", scope)
    assert.include(reading.formatted[0]!, "Eastern Standard Time", scope)
    assert.include(reading.formatted[1]!, "Eastern Daylight Time", scope)
    assert.strictEqual(reading.explicitUtc, "12", scope)
  }
}

const assertFixedZone = (report: typeof Report.Type, zone: typeof fixedZones[number]) => {
  for (const scope of scopes) {
    const reading = report[scope]
    assert.strictEqual(reading.timezone, zone.timezone, scope)
    assert.deepStrictEqual(reading.offsets, Array.from({ length: 6 }, () => zone.offset), scope)
    assert.strictEqual(reading.midnight, zone.midnight, scope)
    assert.strictEqual(reading.explicitUtc, "12", scope)
  }
}

const close = Effect.fn("SessionTimezone.close")(function*(
  connection: Effect.Success<ReturnType<typeof launch>>
) {
  yield* connection.send("Browser.close", {})
  assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0, "clean browser exit")
})

/**
 * The first of `zones` that is none of `taken`. Tokyo and Seoul, the
 * temporary override's, are both UTC+9 all year, so its offsets read the same
 * for either.
 */
const zoneApart = (zones: ReadonlyArray<string>, taken: ReadonlyArray<string>): string => {
  const zone = zones.find((candidate) => !taken.includes(candidate))
  assert.isDefined(zone, `a zone of ${zones.join(", ")} apart from ${taken.join(", ")}`)
  return zone
}

layer(NodeServices.layer, { excludeTestServices: true })("Session timezone", (it) => {
  // Calibrates the probe on the unassigned path: the browser's own time zone.
  // A process-default TZ needs a separate browser for each native zone.
  it.effect("native browser timezone drives Date in every scope", (test) =>
    Effect.gen(function*() {
      test.skip(!withTzVariable, withoutTzVariable)
      const connection = yield* launch([], undefined, { TZ: "America/New_York" })
      const site = yield* serve()
      const context = yield* BrowserContext.make(connection)
      assertNewYork(yield* readContext(context, site))
      yield* close(connection)
      for (const zone of fixedZones) {
        const nativeConnection = yield* launch([], undefined, { TZ: zone.timezone })
        const nativeContext = yield* BrowserContext.make(nativeConnection)
        assertFixedZone(yield* readContext(nativeContext, site), zone)
        yield* close(nativeConnection)
      }
    }).pipe(Effect.scoped))

  for (const form of sessionForms) {
    for (const lazy of [false, true]) {
      it.effect(
        `clearing and detaching temporary overrides restore the Session zone (${
          lazy ? "lazy" : "eager"
        }), ${form.name}`,
        (test) =>
          Effect.gen(function*() {
            test.skip(form.skip !== undefined, form.skip)
            const connection = yield* launch([], undefined, { TZ: "UTC" }, {
              ...Browser.requestSettings,
              enabledFeatures: [
                ...Browser.requestSettings.enabledFeatures,
                ...(lazy ? ["LazyBlinkTimezoneInit"] : [])
              ],
              disabledFeatures: [
                ...Browser.requestSettings.disabledFeatures,
                ...(!lazy ? ["LazyBlinkTimezoneInit"] : [])
              ]
            })
            const site = yield* serve()
            // The regular profile's zone before any Session exists: UTC where
            // the browser reads TZ, and otherwise the system's own.
            const regular = yield* openRegularPage(connection, site.url)
            const regularBefore = yield* readPageDates(regular)
            if (withTzVariable) assert.strictEqual(regularBefore.timezone, "UTC")
            // Zones apart from the host's and from each other, so that the
            // case can tell each from the others on any host.
            const assigned = zoneApart(["America/New_York", "America/Chicago"], [regularBefore.timezone])
            const peerZone = zoneApart(["Europe/Berlin", "Europe/Paris"], [regularBefore.timezone])
            const temporaryZone = zoneApart(["Asia/Tokyo", "Asia/Seoul"], [regularBefore.timezone])
            const context = yield* form.make(connection, { timezone: assigned })
            const peer = yield* form.make(connection, { timezone: peerZone })
            const page = yield* Page.open(context)
            const peerPage = yield* Page.open(peer)
            yield* Page.navigate(page, site.url, { maxWait: "15 seconds" })
            yield* Page.navigate(peerPage, site.url, { maxWait: "15 seconds" })
            const before = yield* readPageDates(page)
            const peerBefore = yield* readPageDates(peerPage)
            assert.strictEqual(before.timezone, assigned)
            assert.strictEqual(peerBefore.timezone, peerZone)
            assert.deepStrictEqual(
              yield* readPageDates(regular),
              regularBefore,
              "the regular profile, once Sessions exist"
            )

            yield* page.send("Emulation.setTimezoneOverride", { timezoneId: temporaryZone })
            const temporary = yield* readPageDates(page)
            assert.strictEqual(temporary.timezone, temporaryZone)
            assert.deepStrictEqual(temporary.offsets, Array.from({ length: 6 }, () => -540))
            yield* page.send("Emulation.setTimezoneOverride", { timezoneId: "" })
            assert.deepStrictEqual(yield* readPageDates(page), before)

            const { sessionId } = yield* connection.send("Target.attachToTarget", {
              targetId: page.targetId,
              flatten: true
            })
            yield* connection.attached(sessionId).send("Emulation.setTimezoneOverride", { timezoneId: temporaryZone })
            assert.deepStrictEqual(yield* readPageDates(page), temporary)
            yield* connection.send("Target.detachFromTarget", { sessionId })
            assert.deepStrictEqual(yield* readPageDates(page), before)
            assert.deepStrictEqual(yield* readPageDates(peerPage), peerBefore)
            assert.deepStrictEqual(yield* readPageDates(regular), regularBefore)
            yield* close(connection)
          }).pipe(Effect.scoped)
      )
    }

    it.effect(`refuses unknown and non-IANA zones before allocating a context, ${form.name}`, (test) =>
      Effect.gen(function*() {
        test.skip(form.skip !== undefined, form.skip)
        const connection = yield* launch()
        const peer = yield* form.make(connection)
        const persona = yield* form.personaParameters(connection)
        for (const timezone of ["", "Nowhere/Missing", "GMT+02:00", "Etc/Unknown", "Pacific Standard Time"]) {
          const error = yield* connection.send("Xrio.createSessionContext", { ...persona, timezone }).pipe(
            Effect.flip
          )
          assert.include(error.message, "timezone", timezone)
          const { browserContextIds } = yield* connection.send("Target.getBrowserContexts", {})
          assert.deepStrictEqual([...browserContextIds], [peer.id], timezone)
        }
        yield* close(connection)
      }).pipe(Effect.scoped))

    it.effect(`accepts IANA aliases and fixed-offset zones with native Date behavior, ${form.name}`, (test) =>
      Effect.gen(function*() {
        test.skip(form.skip !== undefined, form.skip)
        const connection = yield* launch([], undefined, { TZ: "UTC" })
        const site = yield* serve()
        const alias = yield* form.make(connection, { timezone: "US/Eastern" })
        assertNewYork(yield* readContext(alias, site))
        for (const zone of fixedZones) {
          const context = yield* form.make(connection, { timezone: zone.timezone })
          assertFixedZone(yield* readContext(context, site), zone)
        }
        yield* close(connection)
      }).pipe(Effect.scoped))

    it.effect(`assigned Date calculations stay separate from peers and the browser default, ${form.name}`, (test) =>
      Effect.gen(function*() {
        test.skip(form.skip !== undefined, form.skip)
        const connection = yield* launch([], undefined, { TZ: "UTC" })
        const site = yield* serve()
        const regular = yield* openRegularPage(connection, site.url)
        const regularBefore = yield* readPage(regular)
        const berlin = yield* form.make(connection, { timezone: "Europe/Berlin" })
        const newYork = yield* form.make(connection, { timezone: "America/New_York" })
        const unassigned = yield* form.make(connection, { personaAlone: true })
        const native = yield* BrowserContext.make(connection)
        const [berlinReport, newYorkReport, unassignedReport, nativeReport] = yield* Effect.all([
          readContext(berlin, site),
          readContext(newYork, site),
          readContext(unassigned, site),
          readContext(native, site)
        ], { concurrency: "unbounded" })
        assertNewYork(newYorkReport)
        for (const scope of scopes) {
          const reading = berlinReport[scope]
          assert.strictEqual(reading.timezone, "Europe/Berlin", scope)
          assert.deepStrictEqual(reading.offsets, [-60, -120, -60, -60, -60, -120], scope)
          assert.strictEqual(reading.midnight, "2024-12-31T23:00:00.000Z", scope)
          assert.include(reading.formatted[0]!, "Central European Standard Time", scope)
          assert.include(reading.formatted[1]!, "Central European Summer Time", scope)
          assert.deepStrictEqual(unassignedReport[scope], regularBefore[scope], scope)
          assert.deepStrictEqual(nativeReport[scope], regularBefore[scope], scope)
        }
        assert.deepStrictEqual(yield* readPage(regular), regularBefore)
        assertNewYork(yield* readContext(newYork, site))
        yield* close(connection)
      }).pipe(Effect.scoped))
  }
})
