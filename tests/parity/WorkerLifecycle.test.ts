// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio-dev/driver"
import { Effect } from "effect"
import { createServer } from "node:http"
import { browserEventBound, launch } from "./Launch.ts"

/** A shared worker that becomes a service worker's client before its Session is discarded. */
const serve = Effect.fn("WorkerLifecycle.serve")(function*() {
  const server = createServer((request, response) => {
    response.setHeader("cache-control", "no-store")
    if (request.url === "/shared.js") {
      response.setHeader("content-type", "text/javascript")
      response.end(`onconnect=e=>{
        const port=e.ports[0];
        port.onmessage=async()=>port.postMessage(await (await fetch('/controlled')).text());
        port.start();port.postMessage('ready');
      }`)
    } else if (request.url === "/service.js") {
      response.setHeader("content-type", "text/javascript")
      response.end(`oninstall=()=>skipWaiting();
        onactivate=e=>e.waitUntil((async()=>{
          await clients.claim();
          for(const client of await clients.matchAll({type:'window'}))client.postMessage('claimed');
        })());
        onfetch=e=>{if(new URL(e.request.url).pathname==='/controlled')e.respondWith(new Response('controlled'));};`)
    } else if (request.url === "/controlled") {
      response.end("uncontrolled")
    } else {
      response.setHeader("content-type", "text/html")
      response.end(`<!doctype html><script>
        window.worker=new SharedWorker('/shared.js');
        window.ready=new Promise(resolve=>{
          navigator.serviceWorker.onmessage=()=>worker.port.postMessage('check');
          worker.port.onmessage=async()=>{
            worker.port.onmessage=e=>resolve(e.data);
            await navigator.serviceWorker.register('/service.js');
          };
          worker.port.start();
        });
      </script>`)
    }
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
  return `http://127.0.0.1:${port}/`
})

layer(NodeServices.layer, { excludeTestServices: true })("Worker lifecycle", (it) => {
  it.effect("disposing Sessions with shared and service workers leaves the browser alive", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const url = yield* serve()
      for (let iteration = 0; iteration < 3; iteration++) {
        yield* Effect.scoped(Effect.gen(function*() {
          const browserContext = yield* BrowserContext.make(connection)
          const page = yield* Page.open(browserContext)
          yield* Page.navigate(page, url, { maxWait: browserEventBound })
          const reading = yield* page.send("Runtime.evaluate", {
            expression: "window.ready",
            awaitPromise: true,
            returnByValue: true
          })
          assert.isUndefined(reading.exceptionDetails)
          assert.strictEqual(reading.result.value, "controlled")
          // A context can be discarded with live pages and workers. Closing
          // pages first would test a different teardown order.
          yield* connection.send("Target.disposeBrowserContext", { browserContextId: browserContext.id })
        }))
        const version = yield* connection.send("Browser.getVersion", {})
        assert.strictEqual(version.protocolVersion, "1.3")
      }
    }))
})
