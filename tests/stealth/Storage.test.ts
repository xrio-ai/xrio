// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Page } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { evaluate } from "./Evaluate.ts"
import { launch } from "./Launch.ts"
import { serve } from "./StorageSite.ts"

const BlobReading = Schema.Struct({ size: Schema.Natural, sum: Schema.Natural, mismatches: Schema.Natural })

const setup = Effect.fn("Storage.reference")(function*() {
  const site = yield* serve()
  const connection = yield* launch()
  const { targetInfos } = yield* connection.send("Target.getTargets", {})
  const regularId = targetInfos.find((target) => target.type === "page")?.browserContextId
  assert.isDefined(regularId, "the initial page belongs to the regular profile")
  const page = yield* Page.open({ id: regularId ?? "", connection })
  const reload = Effect.fn("Storage.reload")(function*() {
    const navigation = yield* Page.navigate(page, site.url, { maxWait: "10 seconds", until: "load" })
    assert.strictEqual(navigation.response?.status, 200, "the owned storage fixture")
  })
  yield* reload()
  return { page, reload }
})

layer(NodeServices.layer, { excludeTestServices: true })("Storage reference controls", (it) => {
  it.effect("a regular profile commits a one MiB IndexedDB Blob and reads every byte after reload", () =>
    Effect.gen(function*() {
      const { page, reload } = yield* setup()
      yield* evaluate(page, "storage.writeBlob()")
      yield* reload()
      const reading = yield* Schema.decodeUnknownEffect(BlobReading)(yield* evaluate(page, "storage.readBlob()"))
      assert.deepStrictEqual(reading, { size: 1_048_576, sum: 173_015_040, mismatches: 0 })
    }))

  it.effect("the Blob control detects changed bytes even when the size and byte sum are unchanged", () =>
    Effect.gen(function*() {
      const { page, reload } = yield* setup()
      yield* evaluate(page, "storage.writeBlob()")
      yield* evaluate(page, "storage.corruptBlob()")
      yield* reload()
      const reading = yield* Schema.decodeUnknownEffect(BlobReading)(yield* evaluate(page, "storage.readBlob()"))
      assert.deepStrictEqual(reading, { size: 1_048_576, sum: 173_015_040, mismatches: 2 })
    }))
})
