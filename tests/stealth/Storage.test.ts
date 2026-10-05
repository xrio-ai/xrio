// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext, Page } from "@xrio/driver"
import { Effect, Schema } from "effect"
import { compile } from "./CodeCache.ts"
import { evaluate } from "./Evaluate.ts"
import { launch } from "./Launch.ts"
import { serve } from "./StorageSite.ts"

const BlobReading = Schema.Struct({ size: Schema.Natural, sum: Schema.Natural, mismatches: Schema.Natural })
const State = Schema.Struct({
  local: Schema.NullOr(Schema.String),
  session: Schema.NullOr(Schema.String),
  cookie: Schema.NullOr(Schema.String),
  indexedDB: Schema.NullOr(Schema.String),
  cache: Schema.NullOr(Schema.String),
  file: Schema.NullOr(Schema.String)
})
const FileReading = Schema.Struct({
  written: Schema.Natural,
  read: Schema.Natural,
  mismatches: Schema.Natural,
  milliseconds: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
})
const consumedCode = (
  readings: ReadonlyArray<{ readonly consumedCacheSize?: number; readonly cacheRejected?: boolean }>
) => readings.some((reading) => (reading.consumedCacheSize ?? 0) > 0 && reading.cacheRejected === false)
const state = (marker: string | null) => ({
  local: marker,
  session: marker,
  cookie: marker,
  indexedDB: marker,
  cache: marker,
  file: marker
})

const setup = Effect.fn("Storage.setup")(function*(mode: "regular" | "session" = "regular") {
  const site = yield* serve()
  const connection = yield* launch()
  const { targetInfos } = yield* connection.send("Target.getTargets", {})
  const regularId = targetInfos.find((target) => target.type === "page")?.browserContextId
  assert.isDefined(regularId, "the initial page belongs to the regular profile")
  const browserContext = mode === "regular"
    ? { id: regularId ?? "", connection }
    : yield* BrowserContext.make(connection)
  const navigate = Effect.fn("Storage.navigate")(function*(page: Page.Page) {
    const navigation = yield* Page.navigate(page, site.url, { maxWait: "10 seconds", until: "load" })
    assert.strictEqual(navigation.response?.status, 200, "the owned storage fixture")
  })
  const open = Effect.fn("Storage.open")(function*(context: BrowserContext.BrowserContext) {
    const page = yield* Page.open(context)
    yield* navigate(page)
    return page
  })
  const page = yield* open(browserContext)
  const reload = Effect.fn("Storage.reload")(function*() {
    yield* navigate(page)
  })
  yield* reload()
  return { page, reload, connection, browserContext, open, regularId, site }
})

layer(NodeServices.layer, { excludeTestServices: true })("Session storage and reference controls", (it) => {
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

  it.effect("a Session commits a one MiB IndexedDB Blob and reads every byte after reload", () =>
    Effect.gen(function*() {
      const { page, reload } = yield* setup("session")
      yield* evaluate(page, "storage.writeBlob()")
      yield* reload()
      const reading = yield* Schema.decodeUnknownEffect(BlobReading)(yield* evaluate(page, "storage.readBlob()"))
      assert.deepStrictEqual(reading, { size: 1_048_576, sum: 173_015_040, mismatches: 0 })
    }))

  it.effect("concurrent Sessions, the regular profile and a new BrowserContext keep backend data apart", () =>
    Effect.gen(function*() {
      const { page, reload, connection, browserContext, open, regularId } = yield* setup("session")
      const other = yield* BrowserContext.make(connection)
      const otherPage = yield* open(other)
      const regular = yield* open({ id: regularId ?? "", connection })
      const read = Effect.fn("Storage.readState")(function*(target: Page.Page) {
        return yield* Schema.decodeUnknownEffect(State)(yield* evaluate(target, "storage.readState()"))
      })
      assert.deepStrictEqual(yield* read(page), state(null))
      assert.deepStrictEqual(yield* read(otherPage), state(null))
      assert.deepStrictEqual(yield* read(regular), state(null))
      yield* evaluate(page, "storage.writeState('first')")
      assert.deepStrictEqual(yield* read(otherPage), state(null))
      assert.deepStrictEqual(yield* read(regular), state(null))
      yield* evaluate(otherPage, "storage.writeState('second')")
      yield* evaluate(regular, "storage.writeState('default')")
      yield* reload()
      assert.deepStrictEqual(yield* read(page), state("first"))
      assert.deepStrictEqual(yield* read(otherPage), state("second"))
      assert.deepStrictEqual(yield* read(regular), state("default"))
      yield* connection.send("Target.disposeBrowserContext", { browserContextId: browserContext.id })
      const fresh = yield* open(yield* BrowserContext.make(connection))
      assert.deepStrictEqual(yield* read(fresh), state(null))
      assert.deepStrictEqual(yield* read(otherPage), state("second"))
      assert.deepStrictEqual(yield* read(regular), state("default"))
    }))

  it.effect("synchronous origin private file operations return correct bytes in a Session and regular profile", () =>
    Effect.gen(function*() {
      const { page, open, connection, regularId } = yield* setup("session")
      const regular = yield* open({ id: regularId ?? "", connection })
      for (const target of [regular, page]) {
        const reading = yield* Schema.decodeUnknownEffect(FileReading)(
          yield* evaluate(target, "storage.synchronousFile()")
        )
        assert.strictEqual(reading.written, 1_048_576)
        assert.strictEqual(reading.read, 1_048_576)
        assert.strictEqual(reading.mismatches, 0)
        yield* Effect.logInfo("Synchronous origin private file timing", reading)
      }
    }))

  it.effect("a regular profile consumes generated code after repeated execution", () =>
    Effect.gen(function*() {
      const { connection, browserContext, site } = yield* setup()
      assert.isFalse(consumedCode(yield* compile(connection, browserContext, site.origin)), "the reference starts cold")
      let warm = false
      for (let attempt = 0; attempt < 5 && !warm; attempt++) {
        warm = consumedCode(yield* compile(connection, browserContext, site.origin))
      }
      assert.isTrue(warm, "the reference consumes generated code")
    }))
})
