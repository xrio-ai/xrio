// SPDX-License-Identifier: AGPL-3.0-only
import { BatchRequest, type Internal, type InvalidRequest, type JobId } from "@xrio/contract"
import { Batcher } from "@xrio/engine"
import { Effect, Schema } from "effect"

/** What `heldReads` gives: the Batch whose reads are held, the Batcher that holds them, its release and its count. */
interface HeldReads {
  readonly batch: JobId
  readonly held: Batcher.Batcher["Service"]
  readonly release: () => void
  readonly started: () => number
}

/**
 * A Batcher that is the Engine's own, but that its reads of a Batch wait
 * until `release` is called before they read it, so that a `job` call is in
 * flight until then; `started` counts the reads that have begun. The `job`
 * tool reads the Batch before it takes the turn to read its pages, so that
 * any number of such calls are in flight at once.
 */
export const heldReads: Effect.Effect<HeldReads, InvalidRequest | Internal, Batcher.Batcher> = Effect.gen(function*() {
  const real = yield* Batcher.Batcher
  const batch = yield* real.submit(Schema.decodeUnknownSync(BatchRequest)({ urls: ["https://one.example/"] }))
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  let started = 0
  const held = Batcher.Batcher.of({
    ...real,
    get: (id) =>
      Effect.sync(() => started++).pipe(Effect.andThen(Effect.promise(() => released)), Effect.andThen(real.get(id)))
  })
  return { batch, held, release, started: () => started }
})
