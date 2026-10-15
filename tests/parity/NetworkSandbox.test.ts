// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio/driver"
import { Effect, Schedule, Schema } from "effect"
import { createServer } from "node:http"
import { openPageIn } from "../SessionPage.ts"
import { launch } from "./Launch.ts"
import { sandboxedThreads } from "./Seccomp.ts"
import { listen, serveBlankPage } from "./Server.ts"

/** The network service could not be stopped. */
class NetworkServiceKillError extends Schema.TaggedError<NetworkServiceKillError>()("NetworkServiceKillError", {
  cause: Schema.Defect()
}) {}

/**
 * Serves a page on 127.0.0.1 whose server asks for Negotiate authentication,
 * and counts the requests it answers.
 */
const serveNegotiateChallenge = Effect.fn("NetworkSandbox.serveNegotiateChallenge")(function*() {
  let requests = 0
  const server = createServer((_, response) => {
    requests += 1
    response.writeHead(401, { "content-type": "text/html", "www-authenticate": "Negotiate" }).end(
      "<!doctype html><body>"
    )
  })
  return { url: `http://127.0.0.1:${yield* listen(server)}/`, requests: () => requests }
})

const networkService = "network.mojom.NetworkService"

layer(NodeServices.layer, { excludeTestServices: true })("NetworkSandbox", (it) => {
  // The driver's NetworkServiceSandbox, which Chromium leaves off on Linux,
  // and its Local State without Negotiate authentication, whose first
  // challenge would make Chromium restart the network service without the
  // sandbox. Without the feature, the network service carries no filter
  // beyond the browser process's; without the Local State, it is restarted.
  it.effect("the network service keeps every thread under its system call filter when a server asks a Session for Negotiate", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const session = yield* BrowserContext.make(connection)
      const blankPage = yield* serveBlankPage()
      yield* openPageIn(session, blankPage)
      const before = yield* sandboxedThreads(connection, networkService)

      const challenge = yield* serveNegotiateChallenge()
      yield* openPageIn(session, challenge.url)
      assert.isAbove(challenge.requests(), 0, "the challenge reached its server")
      // A restart for the challenge would come before the network service serves another page.
      yield* openPageIn(session, blankPage)
      const after = yield* sandboxedThreads(connection, networkService)
      assert.strictEqual(after.processId, before.processId, "the same network service serves both pages")
    }).pipe(Effect.scoped))

  // An exploit that crashes the network service reaches the one the browser
  // starts in its place. Chromium starts it sandboxed again, since a crash
  // after the process started is not a failed launch.
  it.effect("the network service that replaces a killed one runs every thread under its system call filter", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const session = yield* BrowserContext.make(connection)
      const blankPage = yield* serveBlankPage()
      yield* openPageIn(session, blankPage)
      const killed = yield* sandboxedThreads(connection, networkService)
      yield* Effect.try({
        try: () => process.kill(killed.processId, "SIGKILL"),
        catch: (cause) => new NetworkServiceKillError({ cause })
      })

      // A page loading while the browser starts the new network service can fail, as in Chrome.
      const page = yield* Page.open(session)
      const navigation = yield* Page.navigate(page, blankPage, { until: "load", maxWait: "10 seconds" }).pipe(
        Effect.retry({ schedule: Schedule.spaced("200 millis"), times: 25 })
      )
      assert.isTrue(navigation.loaded, "the page loaded through the new network service")
      const replacement = yield* sandboxedThreads(connection, networkService)
      assert.notStrictEqual(replacement.processId, killed.processId, "another network service serves the page")
    }).pipe(Effect.scoped))
})
