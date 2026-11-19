// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { layer } from "@effect/vitest"
import { Effect } from "effect"
import { createServer } from "node:http"
import { openRegularPage } from "../RegularPage.ts"
import { openSessionPage } from "../SessionPage.ts"
import { closeBrowser, launch } from "./Launch.ts"
import { listen } from "./Server.ts"
import { openList } from "./SuggestionLists.ts"

/** Serves a page with one field, at a fixed place, that lists its datalist's options. */
const datalistPage = Effect.fn("SuggestionList.datalistPage")(function*() {
  const server = createServer((_, response) => {
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(
      `<!doctype html><input list="fruits" style="position:absolute;left:20px;top:20px;width:200px;height:20px">
      <datalist id="fruits"><option value="apple"><option value="apricot"><option value="banana"></datalist>`
    )
  })
  return `http://127.0.0.1:${yield* listen(server)}/`
})

layer(NodeServices.layer, { excludeTestServices: true })("A list of suggestions open as the browser closes", (it) => {
  // On Linux, Chromium 156 freed the browser window's widget before the
  // list's, whose view then used it: a release build ended on SIGSEGV and a
  // DCHECK build on a raw_ptr check. Closing the page, or its Session,
  // before the browser avoided it.
  for (const where of ["regular", "Session"] as const) {
    it.effect(`the browser exits cleanly with a ${where} page's list open`, () =>
      Effect.gen(function*() {
        const site = yield* datalistPage()
        const browser = yield* launch()
        const page = where === "regular"
          ? yield* openRegularPage(browser, site)
          : yield* openSessionPage(browser, site)
        // The browser showed the list. That it is still open as the browser
        // closes, this case does not check: a build without the fix, which
        // ends on a signal here, is what shows that the case reaches it.
        yield* openList(browser, page, 100, 30, "DataList")
        yield* closeBrowser(browser)
      }).pipe(Effect.scoped))
  }
})
