// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Engine, Storage } from "@xrio-dev/engine"
import { findNewer, migrateAsNewer, readAsNewer, refusal } from "@xrio-dev/engine/test/NewerEngine"
import { Cause, Context, Effect, Exit, FileSystem, Layer, Option } from "effect"
import { join } from "node:path"
import { Internal, toErrorBody } from "xrio-contract"
import { withRequestId } from "../src/RequestIds.ts"

/** The wire type of the error body `ended` failed with, if any. */
const findErrorType = (ended: Exit.Failure<unknown, { readonly error: { readonly type: string } }>) =>
  Option.getOrUndefined(Option.map(Cause.findErrorOption(ended.cause), (body) => body.error.type))

/**
 * On a database of its own, `withRequestId` with `options`, of an operation
 * that commits its write, and then a newer Engine migrates the database and
 * Storage finds it, before it answers; with what it wrote.
 */
const committedAsItFinds = (options: { readonly commits?: boolean }) =>
  Effect.gen(function*() {
    // Missing, so that the Engine makes it private: on Windows one already there is used only if private already.
    const directory = join(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(), "state")
    const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
    yield* storage.sql`CREATE TABLE notes (value TEXT NOT NULL)`
    const answer = (requestId: string) =>
      storage.sql`INSERT INTO notes (value) VALUES (${requestId})`.pipe(
        Effect.andThen(findNewer(directory, storage)),
        Effect.as(requestId),
        Effect.orDie
      )
    const ended = yield* Effect.exit(
      withRequestId("Test.submit", answer, options).pipe(
        Effect.provide(Engine.outdatedLayer.pipe(Layer.provide(Layer.succeed(Storage.Storage, storage))))
      )
    )
    return { ended, written: readAsNewer(directory, "SELECT value FROM notes") }
  }).pipe(Effect.scoped)

describe("withRequestId", () => {
  // `Engine.Outdated` as the first test gives it, found as the operation runs; the others run the Engine's own, on
  // real Storage that a newer Engine's migration moves past this Engine's version.
  const outdated = Engine.outdatedOf(refusal)

  it.effect("answers engine_outdated under the request's id once the Engine found the newer version, but for a request that stops it", () =>
    Effect.gen(function*() {
      let found = false
      const provided = Effect.provideService(Engine.Outdated, {
        now: Effect.sync(() => found ? Option.some(outdated) : Option.none()),
        found: Effect.never
      })
      const given: Array<string> = []
      const answer = (requestId: string) => Effect.sync(() => (found = true, given.push(requestId), requestId))
      const refused = yield* Effect.flip(provided(withRequestId("Test.answer", answer)))
      // Under the id the operation was given, which its log lines carry.
      assert.deepStrictEqual(refused, toErrorBody(outdated, given[0]))
      // Found before it starts, too; and a request that stops the Engine is answered as ever.
      assert.strictEqual(
        (yield* Effect.flip(provided(withRequestId("Test.answer", answer)))).error.type,
        "engine_outdated"
      )
      const stopping = yield* provided(withRequestId("Test.stop", answer, { stopsTheEngine: true }))
      assert.isString(stopping)
      // Without the Engine's own, none is found.
      found = false
      assert.isString(yield* withRequestId("Test.answer", answer))
    }))

  it.effect("answers engine_outdated under the request's id when real Storage refuses the operation's own statement", () =>
    Effect.gen(function*() {
      // Missing, so that the Engine makes it private: on Windows one already there is used only if private already.
      const directory = join(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(), "state")
      const storage = yield* Storage.layer(directory).pipe(Layer.build, Effect.map(Context.get(Storage.Storage)))
      // The operation's statement is the first Storage refuses, as a newer Engine migrated the database while it ran:
      // its module's error comes, and the Engine's own `Engine.Outdated` on that Storage has the newer version.
      const given: Array<string> = []
      const answer = (requestId: string) =>
        Effect.sync(() => given.push(requestId)).pipe(
          Effect.andThen(migrateAsNewer(directory)),
          Effect.andThen(storage.sql`SELECT 1`),
          Effect.mapError(() => new Internal({ message: "The job could not be read" })),
          Effect.as(requestId)
        )
      const refused = yield* Effect.flip(
        withRequestId("Test.read", answer).pipe(
          Effect.provide(Engine.outdatedLayer.pipe(Layer.provide(Layer.succeed(Storage.Storage, storage))))
        )
      )
      assert.deepStrictEqual(refused, toErrorBody(Engine.outdatedOf(refusal), given[0]))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("keeps the answer of an operation that commits a write when real Storage then finds the newer version", () =>
    Effect.gen(function*() {
      const kept = yield* committedAsItFinds({ commits: true })
      assert.isTrue(Exit.isSuccess(kept.ended))
      assert.deepStrictEqual(kept.written, [{ value: Exit.isSuccess(kept.ended) ? kept.ended.value : undefined }])
      // An operation that does not keep it, its write committed too, is answered engine_outdated.
      const replaced = yield* committedAsItFinds({})
      assert.lengthOf(replaced.written, 1)
      assert.strictEqual(Exit.isFailure(replaced.ended) ? findErrorType(replaced.ended) : undefined, "engine_outdated")
    }).pipe(Effect.provide(NodeServices.layer)))
})
