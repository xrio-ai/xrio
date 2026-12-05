// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { createSocket } from "node:dgram"
import { createServer } from "node:http"
import * as Browser from "../src/Browser.ts"
import * as BrowserContext from "../src/BrowserContext.ts"
import * as Page from "../src/Page.ts"

class FixtureFailure extends Schema.TaggedError<FixtureFailure>()("FixtureFailure", { message: Schema.String }) {}

/** Each policy has a separate UDP endpoint, so packets from the control cannot contaminate the protected case. */
const probe = Effect.fn("WebRtcPolicy.probe")(function*(webRtcPolicy: Browser.WebRtcPolicy) {
  const datagrams = createSocket("udp4")
  let received = 0
  datagrams.on("message", () => received++)
  const udpPort = yield* Effect.acquireRelease(
    Effect.callback<number, FixtureFailure>((resume) => {
      datagrams.once("error", (error) => resume(Effect.fail(new FixtureFailure({ message: error.message }))))
      datagrams.bind(0, "127.0.0.1", () => resume(Effect.succeed(datagrams.address().port)))
    }),
    () =>
      Effect.callback<void>((resume) => {
        datagrams.close(() => resume(Effect.void))
      })
  )
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "text/html")
    response.end(`<!doctype html><script>
      window.probe=(async()=>{
        const peer=new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:${udpPort}'}]});
        peer.createDataChannel('fixture');
        await peer.setLocalDescription(await peer.createOffer());
        await new Promise(resolve=>setTimeout(resolve,2500));
        peer.close();return true;
      })();
    </script>`)
  })
  const httpPort = yield* Effect.acquireRelease(
    Effect.callback<number, FixtureFailure>((resume) => {
      server.once("error", (error) => resume(Effect.fail(new FixtureFailure({ message: error.message }))))
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        resume(
          address === null || typeof address === "string"
            ? Effect.fail(new FixtureFailure({ message: "The fixture has no TCP port" }))
            : Effect.succeed(address.port)
        )
      })
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections()
        server.close(() => resume(Effect.void))
      })
  )
  const { connection } = yield* Browser.launch({
    executablePath: process.env["XRIO_BROWSER_PATH"] ?? "",
    headless: true,
    screen: { width: 1920, height: 1080 },
    webRtcPolicy,
    environment: Browser.environmentFrom(process.env)
  })
  const page = yield* Page.open(yield* BrowserContext.make(connection))
  yield* Page.navigate(page, `http://127.0.0.1:${httpPort}/`, { maxWait: "10 seconds", until: "load" })
  const result = yield* page.send("Runtime.evaluate", {
    expression: "window.probe",
    awaitPromise: true,
    returnByValue: true
  })
  assert.isUndefined(result.exceptionDetails)
  assert.strictEqual(result.result.value, true)
  return received
})

describe.skipIf(process.env["XRIO_BROWSER_PATH"] === undefined)("WebRTC policy", () => {
  layer(NodeServices.layer, { excludeTestServices: true })("with a live local STUN endpoint", (it) => {
    // Under WebRTC's default policy, gathering opens the browser's UDP sockets
    // on every interface of the machine and announces an mDNS name there, any
    // VPN's or tailnet's interface among them. Linux runs it in a container,
    // whose interfaces lead nowhere; elsewhere it runs only where the
    // machine's owner allows those sockets, by the variable the leak tests'
    // WebRTC controls read (`webRtcControlsRunHere` in tests/leaks/Machine.ts),
    // written out here because no test under packages/ imports from the
    // repository's tests.
    it.effect("the default policy reaches the UDP endpoint", (test) =>
      Effect.gen(function*() {
        if (process.platform !== "linux" && process.env["XRIO_TEST_HOST_WEBRTC"] !== "allowed") {
          test.skip(
            "off Linux, WebRTC's default policy opens UDP sockets on the machine's own network, which XRIO_TEST_HOST_WEBRTC has not allowed"
          )
        }
        assert.isAbove(yield* probe("default"), 0)
      }))
    it.effect("the configured policy sends no non-proxied UDP", () =>
      Effect.gen(function*() {
        assert.strictEqual(yield* probe("disable_non_proxied_udp"), 0)
      }))
  })
})
