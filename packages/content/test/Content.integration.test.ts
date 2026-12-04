// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, Page } from "@xrio-dev/driver"
import { Effect } from "effect"
import { createServer } from "node:http"
import * as Content from "../src/Content.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

// An article whose text a script puts into shadow roots, as sites built from
// web components do: nothing of it is in the HTML the server sends.
const page = `<!DOCTYPE html><html lang="en"><head><title>Field notes</title></head><body>
<nav><a href="/">Home</a></nav>
<x-article><span slot="heading">Notes from the shore</span></x-article>
<script>
customElements.define("x-article", class extends HTMLElement {
  constructor() {
    super()
    const paragraph = "The tide came in slowly over the flats, filling each channel in turn while the birds moved up the beach ahead of it. "
    this.attachShadow({ mode: "closed" }).innerHTML =
      "<article><h1><slot name=heading></slot></h1><p>" + paragraph.repeat(4) + "</p><p>By evening the water had reached the dunes.</p></article>"
  }
})
</script>
</body></html>`

/** Serves the page on a free loopback port until the scope closes. */
const servePage = Effect.acquireRelease(
  Effect.callback<ReturnType<typeof createServer>>((resume) => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      response.end(page)
    })
    server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)))
  }),
  (server) =>
    Effect.callback<void>((resume) => {
      server.closeAllConnections()
      server.close(() => resume(Effect.void))
    })
).pipe(
  Effect.flatMap((server) => {
    const address = server.address()
    return address === null || typeof address === "string"
      ? Effect.die("the page server has no port")
      : Effect.succeed(`http://127.0.0.1:${address.port}/`)
  })
)

layer(NodeServices.layer, { excludeTestServices: true })("Content with a browser", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "renders the text of a page built from web components, as the browser shows it",
    () =>
      Effect.gen(function*() {
        const url = yield* servePage
        const { connection } = yield* Browser.launch({
          executablePath: executablePath ?? "",
          headless: true,
          screen: { width: 1920, height: 1080 },
          webRtcPolicy: "disable_non_proxied_udp",
          environment: Browser.environmentFrom(process.env)
        })
        const browserPage = yield* Page.open(yield* BrowserContext.make(connection))
        const navigation = yield* Page.navigate(browserPage, url, { maxWait: "10 seconds" })
        const html = yield* Page.content(browserPage)
        const content = yield* Content.Content
        const { markdown = "" } = yield* content.render({ html, url: navigation.url }, {
          formats: ["markdown"],
          fullPage: false,
          mode: "headless"
        })
        assert.isTrue(markdown.startsWith("# Notes from the shore\n\nThe tide came in slowly"), markdown)
        assert.include(markdown, "By evening the water had reached the dunes.")
        assert.notInclude(markdown, "Home")
      }).pipe(Effect.provide(Content.layer))
  )
})
