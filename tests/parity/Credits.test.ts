// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { Connection } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { noticeEntries, oneSpaced, requiredCredits } from "../BrowserNotices.ts"
import { browserEventBound, launch } from "./Launch.ts"

/** One entry of the credits page: its title, its homepage link and its license's text. */
const Product = Schema.Struct({ name: Schema.String, url: Schema.String, license: Schema.String })
const Products = Schema.Array(Product)

/**
 * The entries `chrome://credits` lists, once its page has loaded them, read
 * from the page each entry's template writes: a title, a homepage link and
 * the license's text in a `pre`. The page's target closes with the scope.
 */
const readCredits = Effect.fn("Credits.readCredits")(
  function*(connection: Connection.Connection) {
    const { targetId } = yield* Effect.acquireRelease(
      connection.send("Target.createTarget", { url: "chrome://credits" }),
      (created) => connection.send("Target.closeTarget", { targetId: created.targetId }).pipe(Effect.ignore)
    )
    const { sessionId } = yield* connection.send("Target.attachToTarget", { targetId, flatten: true })
    const page = connection.attached(sessionId)
    while (true) {
      const { result } = yield* page.send("Runtime.evaluate", {
        expression: `document.readyState === "complete" ? [...document.querySelectorAll(".product")].map((product) => ({
          name: product.querySelector(".title")?.textContent ?? "",
          url: product.querySelector(".homepage a")?.getAttribute("href") ?? "",
          license: product.querySelector(".license pre")?.textContent ?? ""
        })) : null`,
        returnByValue: true
      })
      if (Array.isArray(result.value) && result.value.length > 0) {
        return yield* Schema.decodeUnknownEffect(Products)(result.value)
      }
      yield* Effect.sleep("50 millis")
    }
  },
  Effect.timeout(browserEventBound)
)

layer(NodeServices.layer, { excludeTestServices: true })("Credits", (it) => {
  // Patch "Declare the credits' extra notice folders", with the build's
  // arguments that name browser/xrio/notices: without it, chrome://credits
  // lists neither Xrio Browser nor the code in it that Chromium's license
  // tool does not find. The credits are written out in requiredCredits, so
  // that an entry's folder removed with its line in the arguments fails too;
  // libaom's and FFmpeg's are Chromium's own, which the notices need whole.
  it.effect("chrome://credits lists each credit a release's notices need, its license text whole", () =>
    Effect.gen(function*() {
      const credits = yield* readCredits(yield* launch())
      for (const { holds, name, url } of requiredCredits) {
        const listed = credits.filter((product) => product.name === name && product.url === url)
        assert.isNotEmpty(listed, `${name} at ${url}`)
        assert.isTrue(
          listed.some(({ license }) => holds.every((words) => oneSpaced(license).includes(oneSpaced(words)))),
          `${name} at ${url}: no entry's text holds ${JSON.stringify(holds)}`
        )
      }
    }).pipe(Effect.scoped))

  it.effect("chrome://credits shows each entry of browser/xrio/notices once, with the text its folder holds", () =>
    Effect.gen(function*() {
      const credits = yield* readCredits(yield* launch())
      for (const entry of noticeEntries()) {
        const listed = credits.filter(({ name, url }) => name === entry.name && url === entry.url)
        assert.lengthOf(listed, 1, `${entry.folder}: ${entry.name} at ${entry.url}`)
        if (entry.license !== undefined) {
          assert.strictEqual(listed[0]?.license.trim(), entry.license.trim(), entry.folder)
        }
      }
    }).pipe(Effect.scoped))
})
