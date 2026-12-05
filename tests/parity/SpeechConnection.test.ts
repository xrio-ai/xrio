// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"
import { createServer } from "node:http"
import { openRegularPage } from "../RegularPage.ts"
import { browserExitBound, launch } from "./Launch.ts"
import { found, notYet, pollElement } from "./Report.ts"
import { listen } from "./Server.ts"
import { onLinux, skipAllUnless, withoutHostSpeech } from "./Skips.ts"
import { startSpeechDispatcher } from "./Speech.ts"

layer(NodeServices.layer, { excludeTestServices: true })("Native speech connection", (it) => {
  skipAllUnless(onLinux, withoutHostSpeech)
  // Enumerating voices without speaking is the smallest shutdown that opens the
  // native speech connection. The old close order passes a release browser but
  // fails its checked pointer on the DCHECK build that CI runs here. Only the
  // regular profile reaches the host's speech service; a Session's lists none.
  it.effect("closes cleanly after enumerating voices without speaking", () =>
    Effect.gen(function*() {
      const runtimeDirectory = yield* startSpeechDispatcher()
      const connection = yield* launch(["--enable-speech-dispatcher"], undefined, { XDG_RUNTIME_DIR: runtimeDirectory })
      const server = createServer((_request, response) => {
        response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><p id="voices"></p><script>
          const publish = () => document.querySelector('#voices').textContent = speechSynthesis.getVoices().length;
          speechSynthesis.onvoiceschanged = publish; publish();
        </script>`)
      })
      const page = yield* openRegularPage(connection, `http://127.0.0.1:${yield* listen(server)}/`)
      assert.strictEqual(page.navigation.response?.status, 200)
      yield* pollElement(page, "#voices", (nodeId) =>
        page.send("DOM.getOuterHTML", { nodeId }).pipe(Effect.map(({ outerHTML }) =>
          /^<p id="voices">[1-9][0-9]*<\/p>$/.test(outerHTML) ? found(outerHTML) : notYet<string>("no voices listed")
        )))
      yield* connection.send("Browser.close", {})
      assert.strictEqual(yield* connection.exitCode.pipe(Effect.timeout(browserExitBound)), 0)
    }).pipe(Effect.scoped))
})
