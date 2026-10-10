// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio/driver"
import { Effect } from "effect"
import { createServer } from "node:http"
import { launch } from "./Launch.ts"
import { listen } from "./Server.ts"
import { startSpeechDispatcher } from "./Speech.ts"

layer(NodeServices.layer, { excludeTestServices: true })("Native speech connection", (it) => {
  // Enumerating voices without speaking is the smallest shutdown that opens the
  // native speech connection. The old close order passes a release browser but
  // fails its checked pointer on the DCHECK build that CI runs here.
  it.effect("closes cleanly after enumerating voices without speaking", () =>
    Effect.gen(function*() {
      const runtimeDirectory = yield* startSpeechDispatcher()
      const connection = yield* launch(["--enable-speech-dispatcher"], undefined, { XDG_RUNTIME_DIR: runtimeDirectory })
      const context = yield* BrowserContext.make(connection)
      const page = yield* Page.open(context)
      const server = createServer((_request, response) => {
        response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><p id="voices"></p><script>
          const publish = () => document.querySelector('#voices').textContent = speechSynthesis.getVoices().length;
          speechSynthesis.onvoiceschanged = publish; publish();
        </script>`)
      })
      const { response } = yield* Page.navigate(page, `http://127.0.0.1:${yield* listen(server)}/`, {
        maxWait: "10 seconds",
        until: "load"
      })
      assert.strictEqual(response?.status, 200)
      yield* Effect.gen(function*() {
        while (true) {
          const { root } = yield* page.send("DOM.getDocument")
          const { nodeId } = yield* page.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#voices" })
          assert.isAbove(nodeId, 0)
          const { outerHTML } = yield* page.send("DOM.getOuterHTML", { nodeId })
          if (/^<p id="voices">[1-9][0-9]*<\/p>$/.test(outerHTML)) return
          yield* Effect.sleep("10 millis")
        }
      }).pipe(Effect.timeout("10 seconds"))
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode, 0)
    }).pipe(Effect.scoped), { timeout: 30_000 })
})
