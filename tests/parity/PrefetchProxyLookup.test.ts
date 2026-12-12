// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { startOf } from "@xrio-dev/driver/test/Processes"
import { Effect, FileSystem, Schema, Stream } from "effect"
import { createHash, X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { connect, type Server, type Socket } from "node:net"
import { browserEventBound, browserExitBound, launch } from "./Launch.ts"
import { killNetworkService } from "./NetworkService.ts"

const certificate = readFileSync(new URL("./fixtures/loopback-test-only.pem", import.meta.url))
const publicKey = new X509Certificate(certificate).publicKey.export({ type: "spki", format: "der" })
const publicKeyHash = createHash("sha256").update(publicKey).digest("base64")
class FixtureFailure extends Schema.TaggedError<FixtureFailure>()("FixtureFailure", { cause: Schema.Unknown }) {}

const listen = Effect.fn("PrefetchProbe.listen")(function*(server: Server) {
  const sockets = new Set<Socket>()
  server.on("connection", (socket: Socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  return yield* Effect.acquireRelease(
    Effect.callback<number, FixtureFailure>((resume) => {
      const onError = (cause: Error) => resume(Effect.fail(new FixtureFailure({ cause })))
      server.once("error", onError)
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", onError)
        const address = server.address()
        resume(
          address === null || typeof address === "string"
            ? Effect.fail(new FixtureFailure({ cause: "no port" }))
            : Effect.succeed(address.port)
        )
      })
    }),
    () =>
      Effect.callback<void, FixtureFailure>((resume) => {
        for (const socket of sockets) socket.destroy()
        server.close((cause) => resume(cause === undefined ? Effect.void : Effect.fail(new FixtureFailure({ cause }))))
      }).pipe(Effect.orDie)
  )
})

const lookupCases = [
  { name: "failure", prefetch: "none", status: "PrefetchNotEligibleExistingProxy", manual: "proxy-error" },
  { name: "disconnect", prefetch: "none", status: "PrefetchNotEligibleExistingProxy", manual: "skip" },
  { name: "direct", prefetch: "direct", status: "PrefetchSuccessfulButNotUsed", manual: "success" },
  { name: "proxy", prefetch: "none", status: "PrefetchNotEligibleExistingProxy", manual: "success" },
  { name: "same-origin", prefetch: "proxy", status: "PrefetchSuccessfulButNotUsed", manual: "success" }
] as const

const serve = Effect.fn("PrefetchProbe.serve")(
  function*(mode: (typeof lookupCases)[number]["name"]) {
    const requests: Array<{ host: string; url: string; purpose: string; viaProxy: boolean }> = []
    const forwardedPorts = new Set<number>()
    const tunnels: Array<string> = []
    let port = 0
    const target = createHttpsServer({ key: certificate, cert: certificate }, (request, response) => {
      requests.push({
        host: request.headers.host ?? "",
        url: request.url ?? "",
        purpose: request.headers["sec-purpose"]?.toString() ?? "",
        viaProxy: forwardedPorts.has(request.socket.remotePort ?? -1)
      })
      if (request.url === "/page") {
        response.writeHead(200, { "content-type": "text/html" }).end(
          `<!doctype html><title>Prefetch fixture</title><link rel="icon" href="data:,"><script type="speculationrules">${
            JSON.stringify({
              prefetch: [{
                source: "list",
                urls: [`https://${mode === "same-origin" ? "referrer" : "target"}.test:${port}/prefetch`],
                eagerness: "immediate"
              }]
            })
          }</script>`
        )
      } else {
        response.writeHead(200, {
          "content-type": "text/html",
          "cache-control": "max-age=600",
          "supports-loading-mode": "credentialed-prefetch"
        }).end("<!doctype html><title>Prefetched page</title>")
      }
    })
    port = yield* listen(target)
    const proxy = createServer((_request, response) => response.writeHead(502).end())
    proxy.on("connect", (request, socket, head) => {
      tunnels.push(request.url ?? "")
      const destination = request.url ?? ""
      if (!destination.endsWith(`:${port}`) || !/^(referrer|target)\.test:/.test(destination)) {
        socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
        return
      }
      const upstream = connect(port, "127.0.0.1", () => {
        if (upstream.localPort !== undefined) forwardedPorts.add(upstream.localPort)
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        if (head.length > 0) upstream.write(head)
        socket.pipe(upstream).pipe(socket)
      })
      upstream.on("error", () => socket.destroy())
      socket.on("error", () => upstream.destroy())
      socket.on("close", () => upstream.destroy())
    })
    const proxyPort = yield* listen(proxy)
    let pacRequests = 0
    const pac = createServer((_request, response) => {
      pacRequests++
      const result = mode === "disconnect"
        ? "var begin = Date.now(); while (Date.now() - begin < 20000) {} return 'DIRECT';"
        : mode === "failure"
        ? "throw new Error('target lookup failed');"
        : mode === "direct"
        ? "return 'DIRECT';"
        : `return 'PROXY 127.0.0.1:${proxyPort}';`
      response.writeHead(200, { "content-type": "application/x-ns-proxy-autoconfig" }).end(
        `function FindProxyForURL(url, host) {
      if (host === 'target.test') { ${result} }
      if (host === 'referrer.test') return 'PROXY 127.0.0.1:${proxyPort}';
      return 'DIRECT';
    }`
      )
    })
    const pacPort = yield* listen(pac)
    return {
      requests,
      tunnels,
      pacRequests: () => pacRequests,
      pacUrl: `http://127.0.0.1:${pacPort}/proxy.pac`,
      pageUrl: `https://referrer.test:${port}/page`,
      targetUrl: `https://target.test:${port}/manual`
    }
  }
)

layer(NodeServices.layer, { excludeTestServices: true })("Prefetch proxy lookup", (it) => {
  for (const session of [false, true]) {
    for (const lookupCase of lookupCases) {
      const mode = lookupCase.name
      const targetLabel = session ? "a Session" : "the regular profile"
      // The disconnect mode ends the network service by its parent, which
      // `killNetworkService` reads with `ps`, a program Windows lacks.
      it.effect.skipIf(mode === "disconnect" && process.platform === "win32")(
        `proxy lookup ${mode} in ${targetLabel}`,
        () =>
          Effect.gen(function*() {
            const fixture = yield* serve(mode)
            const fileSystem = yield* FileSystem.FileSystem
            const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-prefetch-parity-" })
            yield* fileSystem.makeDirectory(`${directory}/Default`, { recursive: true })
            // A mandatory PAC failure reaches the lookup callback as an error.
            // An optional PAC would fall back to DIRECT inside the network service.
            yield* fileSystem.writeFileString(
              `${directory}/Default/Preferences`,
              JSON.stringify({
                proxy: { mode: "pac_script", pac_url: fixture.pacUrl, pac_mandatory: true }
              })
            )
            // Chromium takes `--no-proxy-server` over the profile's proxy,
            // so the profile's proxy file needs the driver's switch left out.
            const connection = yield* launch(
              [
                `--ignore-certificate-errors-spki-list=${publicKeyHash}`,
                "--host-resolver-rules=MAP *.test 127.0.0.1"
              ],
              directory,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              ["--no-proxy-server"]
            )
            const { targetId } = yield* connection.send("Target.createTarget", {
              url: "about:blank",
              ...(session ? { browserContextId: (yield* BrowserContext.make(connection)).id } : {})
            })
            const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
            const page: Page.Page = {
              type: "page",
              targetId,
              cdpSessionId: sessionId,
              ...connection.attached(sessionId)
            }
            const statuses: Array<{ status: string; prefetchStatus: string }> = []
            const events = yield* page.listen("Preload.prefetchStatusUpdated")
            yield* Stream.runForEach(events, (event) =>
              Effect.sync(() => {
                statuses.push(event)
              })).pipe(Effect.forkScoped)
            yield* page.send("Page.enable")
            yield* page.send("Page.setLifecycleEventsEnabled", { enabled: true })
            yield* page.send("Preload.enable")
            const navigation = yield* Page.navigate(page, fixture.pageUrl, {
              until: "load",
              maxWait: browserEventBound
            })
            assert.strictEqual(navigation.loaded, true)
            yield* connection.send("Target.activateTarget", { targetId })
            if (mode === "disconnect") {
              // Keep the real lookup pending, then close its Mojo connection by
              // terminating only this browser's network service. The real pipe must
              // close before that pending lookup can return a result.
              yield* Effect.sleep("1 second")
              assert.isFalse(fixture.requests.some((request) => request.url === "/prefetch"))
              const processes = yield* connection.send("SystemInfo.getProcessInfo")
              const resolver = processes.processInfo.find((info) =>
                info.type === "proxy_resolver.mojom.ProxyResolverFactory"
              )
              assert.isAbove(resolver?.cpuTime ?? 0, 0.1, "the resolver process has consumed CPU before interruption")
              const candidates = processes.processInfo.filter((info) => info.type === "network.mojom.NetworkService")
              assert.strictEqual(candidates.length, 1, "exactly one network service process is reported")
              const candidate = candidates[0]
              if (candidate === undefined) return yield* new FixtureFailure({ cause: "missing network service" })
              // Its start, read before anything is awaited after the browser named it.
              const started = startOf(candidate.id)
              // Only while it is still this browser's (`killNetworkService`), so that an ID given again once the service
              // ended is not signalled.
              const browser = processes.processInfo.find((info) => info.type === "browser")?.id
              const signalled = yield* Effect.try({
                try: () => killNetworkService({ id: candidate.id, browser, started }),
                catch: (cause) => new FixtureFailure({ cause })
              })
              if (!signalled) return yield* new FixtureFailure({ cause: "the network service is not this browser's" })
            }
            yield* Effect.gen(function*() {
              while (!statuses.some((event) => event.status === "Ready" || event.status === "Failure")) {
                yield* Effect.sleep("20 millis")
              }
            }).pipe(Effect.timeout(browserEventBound))
            const terminal = statuses.findLast((event) => event.status === "Ready" || event.status === "Failure")
            const prefetchTunnels = fixture.tunnels.filter((url) => url.startsWith("target.test:"))
            assert.isAbove(fixture.pacRequests(), 0)
            assert.isTrue(
              fixture.tunnels.some((url) => url.startsWith("referrer.test:")),
              "the page used the PAC proxy"
            )
            assert.isTrue(fixture.requests.some((request) => request.url === "/page" && request.viaProxy))
            if (lookupCase.manual !== "skip") {
              const manual = yield* page.send("Page.navigate", { url: fixture.targetUrl })
              if (lookupCase.manual === "proxy-error") {
                assert.strictEqual(manual.errorText, "net::ERR_MANDATORY_PROXY_CONFIGURATION_FAILED")
              } else {
                assert.isUndefined(manual.errorText)
                yield* Effect.gen(function*() {
                  while (!fixture.requests.some((request) => request.url === "/manual")) {
                    yield* Effect.sleep("20 millis")
                  }
                }).pipe(Effect.timeout(browserEventBound))
              }
            }
            yield* connection.send("Browser.close").pipe(Effect.ignore)
            assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
            const prefetched = fixture.requests.filter((request) => request.url === "/prefetch")
            assert.isDefined(terminal, "eligibility finished instead of silently timing out")
            assert.strictEqual(terminal?.prefetchStatus, lookupCase.status)
            assert.deepEqual(prefetchTunnels, [], "isolated prefetch cannot use the profile's proxy")
            if (lookupCase.prefetch === "none") {
              assert.deepEqual(prefetched, [], "an unconfirmed direct route must not receive a prefetch")
            } else {
              assert.strictEqual(prefetched.length, 1)
              assert.strictEqual(prefetched[0]?.purpose, "prefetch")
              assert.strictEqual(prefetched[0]?.viaProxy, lookupCase.prefetch === "proxy")
              const host = lookupCase.prefetch === "proxy" ? "referrer" : "target"
              assert.isTrue(prefetched[0]?.host.startsWith(`${host}.test:`))
            }
            return yield* Effect.void
          })
      )
    }
  }
})
