// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { Connection } from "@xrio-dev/driver"
import { Effect, Schema } from "effect"
import { noticeEntries } from "../BrowserNotices.ts"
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
  // tool does not find.
  it.effect("chrome://credits lists Xrio Browser, and each entry of its own, with its license", () =>
    Effect.gen(function*() {
      const credits = yield* readCredits(yield* launch())
      for (const entry of noticeEntries()) {
        const listed = credits.filter(({ name, url }) => name === entry.name && url === entry.url)
        assert.lengthOf(listed, 1, `${entry.folder}: ${entry.name} at ${entry.url}`)
        const shown = listed[0]?.license.trim() ?? ""
        if (entry.license === undefined) assert.isNotEmpty(shown, entry.folder)
        else assert.strictEqual(shown, entry.license.trim(), entry.folder)
      }
    }).pipe(Effect.scoped))

  // Chromium's own entries carry two texts that a binary's notices must:
  // the Alliance for Open Media's patent license, which libaom's
  // README.chromium names beside its license, and the LGPL 2.1 of the
  // separate media library, FFmpeg's, in its CREDITS.chromium.
  it.effect("chrome://credits keeps the AV1 patent license and the media library's LGPL", () =>
    Effect.gen(function*() {
      const credits = yield* readCredits(yield* launch())
      const license = (name: string) => credits.find((product) => product.name === name)?.license ?? ""
      assert.include(license("Alliance for Open Media Video Codec"), "Alliance for Open Media Patent License 1.0")
      assert.include(license("ffmpeg"), "GNU LESSER GENERAL PUBLIC LICENSE")
      assert.include(license("ffmpeg"), "Version 2.1, February 1999")
    }).pipe(Effect.scoped))
})
