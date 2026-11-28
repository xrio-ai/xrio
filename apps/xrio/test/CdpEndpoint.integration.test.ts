// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@xrio/driver"
import { Effect, FileSystem, Queue, Schema } from "effect"
import { createServer } from "node:http"
import { join } from "node:path"
import * as CdpEndpoint from "../src/CdpEndpoint.ts"
import { engineUnavailable } from "../src/ExitCode.ts"
import * as KeyFile from "../src/KeyFile.ts"
import { cdpClient } from "./CdpClient.ts"
import { answerTo } from "./RawHttp.ts"
import { places, serve, serveEnds } from "./ServeProcess.ts"

// The browser to test, usually a build of Xrio Browser: the Engine starts it as it starts.
const executablePath = process.env["XRIO_BROWSER_PATH"]

// An IP echo endpoint the Guard refuses at once, a private address, so that each Session's check fails fast and
// reaches no network: the Session is handed out with no Exit IP.
const echoEndpoint = ["--echo-endpoint", "http://127.0.0.1:2/"]

const Message = Schema.fromJsonString(Schema.Struct({
  id: Schema.optionalKey(Schema.Int),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  result: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Int, message: Schema.String })),
  sessionId: Schema.optionalKey(Schema.String)
}))
const decode = Schema.decodeUnknownSync(Message)

/**
 * The TCP ports `pid` listens on, each with its address as the kernel writes
 * it, read from `/proc`: those whose sockets the process holds, as its file
 * descriptors name them, among the listening sockets of `/proc/net/tcp` and
 * `tcp6`.
 */
const listening = (pid: number) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const descriptors = yield* fileSystem.readDirectory(`/proc/${pid}/fd`)
    const sockets = new Set<string>()
    for (const descriptor of descriptors) {
      const target = yield* fileSystem.readLink(`/proc/${pid}/fd/${descriptor}`).pipe(Effect.orElseSucceed(() => ""))
      const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1]
      if (inode !== undefined) sockets.add(inode)
    }
    const found: Array<{ readonly address: string; readonly port: number }> = []
    for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
      const rows = (yield* fileSystem.readFileString(table)).split("\n").slice(1)
      for (const row of rows) {
        const [, local, , state, , , , , , inode] = row.trim().split(/\s+/)
        // 0A is a listening socket.
        if (state !== "0A" || local === undefined || inode === undefined || !sockets.has(inode)) continue
        const [address = "", port = "0"] = local.split(":")
        found.push({ address, port: Number.parseInt(port, 16) })
      }
    }
    return found
  })

// 127.0.0.1 as `/proc/net/tcp` writes it, its bytes in the machine's order.
const loopbackInProc = "0100007F"

describe.skipIf(executablePath === undefined || process.platform !== "linux")(
  "xrio serve, the raw CDP endpoint",
  () => {
    it.live(
      "serves no DevTools traffic without --cdp-port: its one listener is the only port it listens on",
      () =>
        Effect.gen(function*() {
          const where = yield* places
          const { drained, handle, url } = yield* serve(where, echoEndpoint)
          const address = new URL(url)
          const ports = yield* listening(handle.pid)
          assert.deepStrictEqual(
            ports.map(({ port }) => port),
            [Number(address.port)]
          )
          const fileSystem = yield* FileSystem.FileSystem
          const key = (yield* fileSystem.readFileString(join(where.stateDirectory, KeyFile.fileName))).trim()
          const answer = yield* answerTo(
            address.hostname,
            Number(address.port),
            `GET ${CdpEndpoint.path} HTTP/1.1\r\nHost: ${address.host}\r\nAuthorization: Bearer ${key}\r\n`
              + "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n"
              + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
          )
          assert.strictEqual(answer.statusLine, "HTTP/1.1 404 Not Found")
          yield* handle.kill({ killSignal: "SIGTERM" })
          assert.strictEqual((yield* drained).stdout, `${url}\n`)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      120_000
    )

    it.live(
      "with --cdp-port, serves each DevTools client a Client Session of its own on 127.0.0.1, and no other's",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const where = yield* places
          const { drained, handle, url, urls } = yield* serve(where, [...echoEndpoint, "--cdp-port", "0"], { lines: 2 })
          const endpoint = urls[1] ?? ""
          assert.match(endpoint, /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser$/)
          const cdpPort = Number(new URL(endpoint).port)
          const ports = yield* listening(handle.pid)
          assert.sameMembers(ports.map(({ port }) => port), [Number(new URL(url).port), cdpPort])
          assert.strictEqual(ports.find(({ port }) => port === cdpPort)?.address, loopbackInProc)

          const key = (yield* fileSystem.readFileString(join(where.stateDirectory, KeyFile.fileName))).trim()
          const first = yield* cdpClient(endpoint, key)
          const call = (client: typeof first, id: number, method: string, params: object = {}, sessionId?: string) =>
            Effect.gen(function*() {
              let message = decode(yield* client.call(id, method, params, sessionId))
              while (message.id !== id) message = decode(yield* client.next)
              return message
            })
          assert.match(
            String((yield* call(first, 1, "Browser.getVersion")).result?.["product"]),
            /^(Headless)?Chrome\//
          )
          yield* call(first, 2, "Target.setAutoAttach", {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true
          })
          // Its page, held until it lets it run, as Playwright's connectOverCDP expects.
          const opened = yield* Effect.andThen(
            Effect.sync(() =>
              first.socket.send(
                JSON.stringify({ id: 3, method: "Target.createTarget", params: { url: "about:blank" } })
              )
            ),
            Effect.gen(function*() {
              let targetId: string | undefined
              let attached: Record<string, unknown> | undefined
              while (targetId === undefined || attached === undefined) {
                const message = decode(yield* first.next)
                const made = message.result?.["targetId"]
                if (message.id === 3 && typeof made === "string") targetId = made
                if (message.method === "Target.attachedToTarget") attached = message.params
              }
              return { targetId, attached }
            })
          )
          assert.isTrue(opened.attached["waitingForDebugger"])
          const page = String(opened.attached["sessionId"])
          yield* call(first, 4, "Runtime.runIfWaitingForDebugger", {}, page)
          const evaluated = yield* call(
            first,
            5,
            "Runtime.evaluate",
            { expression: "1 + 1", returnByValue: true },
            page
          )
          assert.deepStrictEqual(evaluated.result?.["result"], { type: "number", value: 2, description: "2" })
          for (const [id, method] of [[6, "Browser.close"], [7, "Xrio.createSessionContext"]] as const) {
            assert.strictEqual((yield* call(first, id, method)).error?.code, -32000, method)
          }

          // Another client, with a Session of its own, reaches nothing of the first's. Its Client Session holds no
          // page, frame or worker as it connects: none is open but those the client opens.
          const second = yield* cdpClient(endpoint, key)
          const listed = yield* call(second, 1, "Target.getTargets")
          assert.deepStrictEqual(listed.result, { targetInfos: [] })
          for (
            const [id, method, params] of [
              [2, "Target.attachToTarget", { targetId: opened.targetId, flatten: true }],
              [3, "Target.closeTarget", { targetId: opened.targetId }]
            ] as const
          ) {
            assert.include(String((yield* call(second, id, method, params)).error?.message), "not given", method)
          }

          // The first goes, and the second goes on.
          yield* Effect.sync(() => first.socket.close())
          yield* first.closed
          assert.strictEqual((yield* call(second, 4, "Browser.getVersion")).id, 4)

          // Targets that hold a credential, refused with the key and without it: the answers' log lines hold
          // nothing of it.
          for (const target of ["//reader:m4rk3r@example.test/devtools/browser", "/devtools/browser;token=m4rk3r"]) {
            for (const authorization of ["", `Authorization: Bearer ${key}\r\n`]) {
              const refused = yield* answerTo(
                "127.0.0.1",
                cdpPort,
                `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${cdpPort}\r\n${authorization}\r\n`
              )
              assert.include(
                ["HTTP/1.1 400 Bad Request", "HTTP/1.1 401 Unauthorized", "HTTP/1.1 404 Not Found"],
                refused.statusLine,
                target
              )
            }
          }

          yield* handle.kill({ killSignal: "SIGTERM" })
          assert.strictEqual(yield* handle.exitCode, 130)
          const written = yield* drained
          assert.strictEqual(written.stdout, `${url}\n${endpoint}\n`)
          assert.notInclude(written.stderr, key)
          assert.notInclude(written.stderr, "m4rk3r")
          assert.include(written.stderr, "Sent HTTP response")
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      120_000
    )

    it.live(
      "with --no-authentication, still asks every client for the key file's key, while the REST API takes none",
      () =>
        Effect.gen(function*() {
          const fileSystem = yield* FileSystem.FileSystem
          const where = yield* places
          const { drained, handle, url, urls } = yield* serve(
            where,
            [...echoEndpoint, "--no-authentication", "--cdp-port", "0"],
            { lines: 2 }
          )
          const endpoint = urls[1] ?? ""
          const cdpPort = Number(new URL(endpoint).port)
          // The REST listener serves a request without a key.
          const health = yield* Effect.promise(() => fetch(`${url}/v1/health`))
          assert.strictEqual(health.status, 200)
          // The endpoint refuses a WebSocket's upgrade without the key, and one with a key not the key file's.
          const upgrade = (authorization: string) =>
            answerTo(
              "127.0.0.1",
              cdpPort,
              `GET ${CdpEndpoint.path} HTTP/1.1\r\nHost: 127.0.0.1:${cdpPort}\r\n${authorization}`
                + "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n"
                + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
            )
          for (const authorization of ["", `Authorization: Bearer ${"A".repeat(43)}\r\n`]) {
            const refused = yield* upgrade(authorization)
            assert.strictEqual(refused.statusLine, "HTTP/1.1 401 Unauthorized", authorization)
          }
          // The key file is kept for it, and its key opens a Client Session.
          const key = (yield* fileSystem.readFileString(join(where.stateDirectory, KeyFile.fileName))).trim()
          const client = yield* cdpClient(endpoint, key)
          let version = decode(yield* client.call(1, "Browser.getVersion"))
          while (version.id !== 1) version = decode(yield* client.next)
          assert.match(String(version.result?.["product"]), /^(Headless)?Chrome\//)
          yield* handle.kill({ killSignal: "SIGTERM" })
          const written = yield* drained
          // One client connected, the one with the key.
          assert.strictEqual(written.stderr.split("A DevTools client connected").length - 1, 1)
          assert.notInclude(written.stderr, key)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      120_000
    )

    it.live(
      "refuses a web page on 127.0.0.1 in a real browser that opens a WebSocket to it, or fetches it",
      () =>
        Effect.gen(function*() {
          const where = yield* places
          const { drained, handle, urls } = yield* serve(where, [...echoEndpoint, "--cdp-port", "0"], { lines: 2 })
          const endpoint = urls[1] ?? ""
          const httpEndpoint = endpoint.replace(/^ws:/, "http:")
          // A page of a site on this machine that tries the endpoint both ways, and reports what it saw.
          const reports = yield* Queue.unbounded<string>()
          const page = [
            "<!DOCTYPE html><title>Probe</title><script>",
            `const report = (what) => fetch("/report?" + encodeURIComponent(what))`,
            `const socket = new WebSocket(${JSON.stringify(endpoint)})`,
            `socket.onopen = () => report("websocket opened")`,
            `socket.onclose = (event) => report("websocket closed " + event.code)`,
            // Across origins, with the page's Origin, and without one, as a fetch that reads nothing of the answer.
            `fetch(${JSON.stringify(httpEndpoint)}).then(() => report("cors answered"), () => report("cors failed"))`,
            `fetch(${JSON.stringify(httpEndpoint)}, { mode: "no-cors" })`,
            `  .then(() => report("no-cors answered"), () => report("no-cors failed"))`,
            "</script>"
          ].join("\n")
          const site = yield* Effect.acquireRelease(
            Effect.callback<ReturnType<typeof createServer>>((resume) => {
              const server = createServer((request, response) => {
                if (request.url?.startsWith("/report?") === true) {
                  Queue.offerUnsafe(reports, decodeURIComponent(request.url.slice("/report?".length)))
                  response.end()
                  return
                }
                response.writeHead(200, { "content-type": "text/html" })
                response.end(page)
              })
              server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)))
            }),
            (server) =>
              Effect.callback<void>((resume) => {
                server.close(() => resume(Effect.void))
              })
          )
          const address = site.address()
          const sitePort = address === null || typeof address === "string" ? 0 : address.port
          const { connection } = yield* Browser.launch({
            executablePath: executablePath ?? "",
            headless: true,
            screen: { width: 1920, height: 1080 },
            webRtcPolicy: "default",
            environment: Browser.environmentFrom(process.env)
          })
          yield* connection.send("Target.createTarget", { url: `http://127.0.0.1:${sitePort}/` })
          const seen = new Set<string>()
          while (["websocket ", "cors ", "no-cors "].some((kind) => ![...seen].some((what) => what.startsWith(kind)))) {
            seen.add(yield* Queue.take(reports))
          }
          // The handshake failed, as a refused WebSocket's does, and nothing opened.
          assert.include([...seen], "websocket closed 1006")
          assert.notInclude([...seen], "websocket opened")
          yield* handle.kill({ killSignal: "SIGTERM" })
          const written = yield* drained
          // The endpoint refused the two requests with the page's Origin for it, before it read the key the page has
          // not got, and so with 400; the one without an Origin, for its key, with 401. No client was served. These
          // are the only answers `xrio serve` sent, each line naming no route, since each was refused before routing.
          const answers = written.stderr.split("\n").filter((line) => line.includes("Sent HTTP response"))
          const statuses = answers.map((line) => Number(/"http\.status":(\d+)/.exec(line)?.[1]))
          assert.sameMembers(statuses, [400, 400, 401])
          for (const line of answers) assert.notInclude(line, "http.route")
          assert.notInclude(written.stderr, "A DevTools client connected")
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      120_000
    )

    it.live(
      "ends xrio serve as an Engine that cannot start when the endpoint's port is held",
      () =>
        Effect.gen(function*() {
          // A port of 127.0.0.1 another listener holds, the test's own.
          const holder = createServer()
          const port = yield* Effect.callback<number>((resume) => {
            holder.listen(0, "127.0.0.1", () => {
              const address = holder.address()
              resume(Effect.succeed(typeof address === "object" && address !== null ? address.port : 0))
            })
          })
          yield* Effect.addFinalizer(() => Effect.sync(() => holder.close()))
          const where = yield* places
          const ended = yield* serveEnds(where, [...echoEndpoint, "--cdp-port", String(port)])
          assert.strictEqual(ended.exitCode, engineUnavailable)
          assert.include(ended.stderr, `The raw CDP endpoint cannot listen on 127.0.0.1 port ${port}`)
          assert.strictEqual(ended.stdout, "")
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      120_000
    )
  }
)
