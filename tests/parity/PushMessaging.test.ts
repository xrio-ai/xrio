// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { Page } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { createServer } from "node:http"
import { createServer as createTcpServer } from "node:net"
import { openRegularPage } from "../RegularPage.ts"
import { openSessionPage } from "../SessionPage.ts"
import { browserExitBound, launch } from "./Launch.ts"

// Chromium's endpoint overrides let the real GCM client reach a local service.
// A valid AndroidCheckinResponse needs stats_ok (field 1), android_id (field 7)
// and security_token (field 8). IDs 1 and 2 are fixture credentials.
const checkinResponse = Buffer.from("0801390100000000000000410200000000000000", "hex")
// The standard P-256 generator is a valid public application-server key.
const applicationServerKey = Buffer.from(
  "046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2964fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5",
  "hex"
).toString("base64")

const serve = Effect.fn("PushMessaging.serve")(function*() {
  const started = performance.now()
  let firstPushRequestMs: number | undefined
  const requests: Array<string> = []
  const registrations: Array<string> = []
  let connections = 0
  const server = createServer((request, response) => {
    const url = request.url ?? "/"
    requests.push(url)
    if (url === "/checkin" || url === "/register3") firstPushRequestMs ??= performance.now() - started
    if (url === "/checkin") {
      response.writeHead(200, { "content-type": "application/x-protobuf" }).end(checkinResponse)
    } else if (url === "/register3") {
      const chunks: Array<Buffer> = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString())
        registrations.push(form.get("X-subtype") ?? form.get("app") ?? "")
        response.writeHead(200, { "content-type": "text/plain" }).end("token=fixture-token")
      })
    } else if (url === "/service.js") {
      // The service worker subscribes when a page sends it the key.
      response.writeHead(200, { "content-type": "text/javascript" }).end(`oninstall=()=>skipWaiting();
        onmessage=(event)=>registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:event.data})
          .then((subscription)=>({endpoint:subscription.endpoint}),(error)=>({error:error.name,message:error.message}))
          .then((report)=>event.source.postMessage(report));`)
    } else if (url === "/subscribe" || url === "/subscribe?from=worker") {
      response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><script>
        window.report=(async()=>{
          try {
            await navigator.serviceWorker.register('/service.js');
            const registration=await navigator.serviceWorker.ready;
            const key=Uint8Array.from(atob('${applicationServerKey}'),c=>c.charCodeAt(0));
            if (location.search==='?from=worker') {
              return await new Promise((resolve)=>{
                navigator.serviceWorker.onmessage=(event)=>resolve(event.data);
                registration.active.postMessage(key);
              });
            }
            const subscription=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});
            return {endpoint:subscription.endpoint};
          } catch(error) { return {error:error.name,message:error.message}; }
        })();
      </script>`)
    } else {
      response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Local page</title>")
    }
  })
  const tcpServer = createTcpServer((socket) => {
    connections++
    socket.destroy()
  })
  const port = yield* Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        resume(address === null || typeof address === "string" ? Effect.die("no port") : Effect.succeed(address.port))
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections()
        server.close(() => resume(Effect.void))
      })
  )
  const tcpPort = yield* Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      tcpServer.listen(0, "127.0.0.1", () => {
        const address = tcpServer.address()
        resume(address === null || typeof address === "string" ? Effect.die("no port") : Effect.succeed(address.port))
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        tcpServer.close(() => resume(Effect.void))
      })
  )
  return {
    url: `http://127.0.0.1:${port}/`,
    switches: [
      `--gcm-checkin-url=http://127.0.0.1:${port}/checkin`,
      `--gcm-registration-url=http://127.0.0.1:${port}/register3`,
      `--gcm-mcs-endpoint=https://127.0.0.1:${tcpPort}`
    ],
    requests,
    firstPushRequestMs: () => firstPushRequestMs,
    registrations,
    connections: () => connections
  }
})

const Refusal = Schema.Struct({ error: Schema.String, message: Schema.String })

/** What the fixture page's subscription attempt answered, which the page runs itself; CDP only reads it. */
const report = Effect.fn("PushMessaging.report")(function*(page: Page.Page) {
  const reading = yield* page.send("Runtime.evaluate", {
    expression: "window.report",
    awaitPromise: true,
    returnByValue: true
  })
  assert.isUndefined(reading.exceptionDetails)
  return reading.result.value
})

layer(NodeServices.layer, { excludeTestServices: true })("Push messaging", (it) => {
  it.effect("an empty browser makes no push requests while idle or loading a local page", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      const connection = yield* launch(fixture.switches)
      // The unchanged build first reached the fixture 5.14 seconds after the fixture started;
      // each 15-second window leaves room for startup on a busy machine.
      yield* Effect.sleep("15 seconds")
      yield* connection.send("Target.createTarget", { url: fixture.url })
      yield* Effect.sleep("15 seconds")
      assert.deepEqual(
        fixture.requests.filter((url) => url === "/checkin" || url === "/register3"),
        [],
        `browser-owned push registrations: ${
          fixture.registrations.join(", ")
        }; first request ${fixture.firstPushRequestMs()} ms after the fixture started`
      )
      assert.strictEqual(fixture.connections(), 0, "no MCS connection was attempted")
      assert.include(fixture.requests, "/", "the local page reached its server")
      yield* connection.send("Browser.close").pipe(Effect.ignore)
      const exitCode = yield* connection.exitCode.pipe(Effect.timeout(browserExitBound))
      assert.strictEqual(exitCode, 0, "a policy listener that never started shuts down cleanly")
    }))
  it.effect("a page can still subscribe with notification permission", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      const connection = yield* launch(fixture.switches)
      yield* connection.send("Browser.grantPermissions", { origin: fixture.url, permissions: ["notifications"] })
      const page = yield* openRegularPage(connection, `${fixture.url}subscribe`)
      const subscribed = yield* Schema.decodeUnknownEffect(Schema.Struct({ endpoint: Schema.String }))(
        yield* report(page)
      )
      assert.match(subscribed.endpoint, /^https:\/\/[^/]+\/(?:fcm\/send|(?:preprod\/)?wp)\/fixture-token$/)
      assert.isTrue(fixture.registrations.some((app) => app.startsWith("wp:")), fixture.registrations.join(", "))
    }))
  it.effect("a Session refuses a push subscription without permission as a regular profile does", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      const connection = yield* launch(fixture.switches)
      const refusals: Array<typeof Refusal.Type> = []
      // A page asks for permission, which a headless screen denies; a service
      // worker cannot ask, so it is refused without a prompt. The worker goes
      // first, so that every case meets the origin with no decision stored.
      for (const path of ["subscribe?from=worker", "subscribe"]) {
        const regular = yield* report(yield* openRegularPage(connection, `${fixture.url}${path}`))
        const session = yield* report(yield* openSessionPage(connection, `${fixture.url}${path}`))
        refusals.push(
          yield* Schema.decodeUnknownEffect(Refusal)(regular),
          yield* Schema.decodeUnknownEffect(Refusal)(session)
        )
      }
      // Off the record, Chromium refused with an AbortError, though with the
      // same message.
      const refused = { error: "NotAllowedError", message: "Registration failed - permission denied" }
      assert.deepEqual(refusals, [refused, refused, refused, refused])
    }))
})
