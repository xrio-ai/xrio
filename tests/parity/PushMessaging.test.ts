// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { type Connection, Page } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { createServer } from "node:http"
import { createServer as createTcpServer } from "node:net"
import { launch } from "./Launch.ts"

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
      response.writeHead(200, { "content-type": "text/javascript" }).end("oninstall=()=>skipWaiting()")
    } else if (url === "/subscribe") {
      response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><script>
        window.report=(async()=>{
          try {
            await navigator.serviceWorker.register('/service.js');
            const registration=await navigator.serviceWorker.ready;
            const key=Uint8Array.from(atob('${applicationServerKey}'),c=>c.charCodeAt(0));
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

// Off-the-record profiles already reject push. A regular profile is needed
// to detect removal of the working page-requested subscription path.
const openRegularPage = Effect.fn("PushMessaging.openRegularPage")(function*(
  connection: Connection.Connection,
  url: string
) {
  const { targetId } = yield* Effect.acquireRelease(
    connection.send("Target.createTarget", { url: "about:blank" }),
    (created) => connection.send("Target.closeTarget", { targetId: created.targetId }).pipe(Effect.ignore)
  )
  const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
  const page: Page.Page = { targetId, cdpSessionId: sessionId, ...connection.attached(sessionId) }
  yield* page.send("Page.enable")
  yield* page.send("Page.setLifecycleEventsEnabled", { enabled: true })
  yield* Page.navigate(page, url, { maxWait: "10 seconds", until: "load" })
  return page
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
      const exitCode = yield* connection.exitCode.pipe(Effect.timeout("10 seconds"))
      assert.strictEqual(exitCode, 0, "a policy listener that never started shuts down cleanly")
    }))
  it.effect("a page can still subscribe with notification permission", () =>
    Effect.gen(function*() {
      const fixture = yield* serve()
      const connection = yield* launch(fixture.switches)
      yield* connection.send("Browser.grantPermissions", { origin: fixture.url, permissions: ["notifications"] })
      const page = yield* openRegularPage(connection, `${fixture.url}subscribe`)
      // The fixture runs the probe itself; CDP only reads its result.
      const reading = yield* page.send("Runtime.evaluate", {
        expression: "window.report",
        awaitPromise: true,
        returnByValue: true
      })
      assert.isUndefined(reading.exceptionDetails)
      const report = yield* Schema.decodeUnknownEffect(Schema.Struct({ endpoint: Schema.String }))(reading.result.value)
      assert.match(report.endpoint, /^https:\/\/[^/]+\/(?:fcm\/send|(?:preprod\/)?wp)\/fixture-token$/)
      assert.isTrue(fixture.registrations.some((app) => app.startsWith("wp:")), fixture.registrations.join(", "))
    }))
})
