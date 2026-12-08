// SPDX-License-Identifier: AGPL-3.0-only
import { Batcher, Jobs } from "@xrio-dev/engine"
import { Effect, Schema } from "effect"
import { BatchRequest, type Internal, type InvalidRequest, type JobId } from "xrio-contract"

/** A Batch, its gated job reader and the controls for observing and releasing reads. */
interface HeldReads {
  readonly batch: JobId
  readonly held: Jobs.Jobs["Service"]
  /** Resolves when the reader starts its first gated read. */
  readonly firstRead: Promise<void>
  readonly release: () => void
  readonly started: () => number
}

/**
 * A reader of jobs that is the Engine's own, the one the `job` tool reads
 * through, but that its reads of a job wait until `release` is called before
 * they read it, so that a `job` call is in flight until then; `started`
 * counts the reads that have begun. The `job` tool reads the job before it
 * takes the turn to read its pages, so that any number of such calls are in
 * flight at once.
 */
export const heldReads: Effect.Effect<
  HeldReads,
  InvalidRequest | Internal,
  Batcher.Batcher | Jobs.Jobs
> = Effect.gen(function*() {
  const batch = yield* (yield* Batcher.Batcher).submit(
    Schema.decodeUnknownSync(BatchRequest)({ urls: ["https://one.example/"] })
  )
  const real = yield* Jobs.Jobs
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  const { promise: firstRead, resolve: signalFirstRead } = Promise.withResolvers<void>()
  let started = 0
  const held = Jobs.Jobs.of({
    ...real,
    get: (id) =>
      Effect.sync(() => {
        if (++started === 1) signalFirstRead()
      }).pipe(Effect.andThen(Effect.promise(() => released)), Effect.andThen(real.get(id)))
  })
  return { batch, held, firstRead, release, started: () => started }
})
