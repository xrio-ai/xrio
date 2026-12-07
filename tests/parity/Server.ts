// SPDX-License-Identifier: AGPL-3.0-only
import { assert } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { Server, Socket } from "node:net"

/** A local site whose pages report what a page can read about its browser. */
interface Site {
  /** The probe page, on 127.0.0.1. */
  readonly url: string
  /** Every request's raw headers, by host and path. */
  readonly headers: ReadonlyMap<string, ReadonlyArray<string>>
  /** The loopback port shared by both fixture sites. */
  readonly port: number
}

/** Reads a named header from Node's alternating raw header names and values. */
export const headerValue = (rawHeaders: ReadonlyArray<string>, name: string): string | undefined => {
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === name) return rawHeaders[index + 1]
  }
  return undefined
}

/** A fixture server that could not listen, or has no TCP port. */
export class FixtureServerError extends Schema.TaggedError<FixtureServerError>()("FixtureServerError", {
  message: Schema.String
}) {}

/**
 * Binds a fixture, an HTTP server or any other TCP server, to loopback, and
 * closes every connection it accepted when the scope ends.
 */
export const listen = Effect.fn("Server.listen")(function*(server: Server) {
  const sockets = new Set<Socket>()
  server.on("connection", (socket: Socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
  })
  return yield* Effect.acquireRelease(
    Effect.callback<number, FixtureServerError>((resume) => {
      const onError = (error: Error) => resume(Effect.fail(new FixtureServerError({ message: error.message })))
      server.once("error", onError)
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", onError)
        const address = server.address()
        resume(
          address === null || typeof address === "string"
            ? Effect.fail(new FixtureServerError({ message: "The fixture server has no TCP port" }))
            : Effect.succeed(address.port)
        )
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resume(Effect.void))
      })
  )
})

/**
 * The same address of a fixture served on 127.0.0.1, on `localhost`: another
 * site, so that its pages run in renderer processes of their own.
 */
export const crossSite = (url: string): string => {
  const other = new URL(url)
  assert.strictEqual(other.hostname, "127.0.0.1", "a fixture served on 127.0.0.1")
  other.hostname = "localhost"
  return other.href
}

/**
 * Serves an empty page on 127.0.0.1, a secure context like the probe pages,
 * for cases that only need somewhere to run a script.
 */
export const serveBlankPage = Effect.fn("Server.serveBlankPage")(function*() {
  const server = createServer((_, response) =>
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end("<!doctype html><body>")
  )
  return `http://127.0.0.1:${yield* listen(server)}/`
})

const inputProbe = `const input = () => ({
  fine: matchMedia('(pointer: fine)').matches,
  coarse: matchMedia('(pointer: coarse)').matches,
  none: matchMedia('(pointer: none)').matches,
  anyFine: matchMedia('(any-pointer: fine)').matches,
  hover: matchMedia('(hover: hover)').matches,
  anyHover: matchMedia('(any-hover: hover)').matches,
  touchPoints: navigator.maxTouchPoints
})`

/**
 * The probe page frames a page on `localhost`, another site, so the frame runs
 * in a renderer process of its own, as cross-site frames do on desktop. The
 * page's `window.report` then resolves to what the page, the frame and a
 * dedicated worker each read.
 */
const pages = (port: number): Record<string, { readonly type: string; readonly body: string }> => {
  const readIdentity = `async function readIdentity() {
        const { userAgent, appVersion, appName, appCodeName, product } = navigator;
        const data = navigator.userAgentData;
        const userAgentData = data ? {
          brands: data.brands,
          ...await data.getHighEntropyValues(["uaFullVersion", "fullVersionList"])
        } : null;
        return { userAgent, appVersion, appName, appCodeName, product, userAgentData };
      }`
  return {
    "/": {
      type: "text/html",
      body: `<!DOCTYPE html>
<script>
${inputProbe}
${readIdentity}
const fromFrame = new Promise((resolve) => addEventListener("message", (event) => resolve(event.data)))
const fromWorker = new Promise((resolve) => { new Worker("/worker.js").onmessage = (event) => resolve(event.data) })
const fromPage = readIdentity().then(async identity => {
  await fetch("/hints?page");
  return { ...identity, webdriver: navigator.webdriver, input: input() };
});
window.report = Promise.all([fromPage, fromFrame, fromWorker]).then(([page, frame, worker]) => ({ page, frame, worker }))
window.input = input
</script>
<button style="position:fixed;left:10px;top:10px;width:100px;height:40px" onclick="window.clicked = event.isTrusted">click</button>
<iframe src="http://localhost:${port}/frame"></iframe>`
    },
    "/frame": {
      type: "text/html",
      body: `<!DOCTYPE html>
<script>${inputProbe}
${readIdentity}
readIdentity().then(async identity => {
  await fetch("/hints?frame");
  parent.postMessage({ ...identity, webdriver: navigator.webdriver, input: input() }, "*");
});</script>`
    },
    "/worker.js": {
      type: "text/javascript",
      body: `${readIdentity}
      readIdentity().then(async identity => {
        await fetch("/hints?worker");
        postMessage(identity);
      });`
    }
  }
}

/** Serves the page, frame and worker probes until the scope closes. */
export const serve = Effect.fn("Server.serve")(function*() {
  const headers = new Map<string, ReadonlyArray<string>>()
  const server = createServer()
  const port = yield* listen(server)
  const site = pages(port)
  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    const path = request.url ?? "/"
    headers.set(`${request.headers.host}${path}`, [...request.rawHeaders])
    response.setHeader("Accept-CH", "Sec-CH-UA-Full-Version, Sec-CH-UA-Full-Version-List")
    response.setHeader(
      "Permissions-Policy",
      `ch-ua-full-version=(self "http://localhost:${port}"), ch-ua-full-version-list=(self "http://localhost:${port}")`
    )
    if (path.startsWith("/hints?")) {
      response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" }).end("received")
      return
    }
    const page = site[path]
    if (page === undefined) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { "content-type": page.type, "cache-control": "no-store" }).end(page.body)
  })
  const served: Site = {
    url: `http://127.0.0.1:${port}/`,
    headers,
    port
  }
  return served
})
