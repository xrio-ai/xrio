// SPDX-License-Identifier: MIT
/**
 * PROBE, not to merge: `FollowProcess.ts`, with the time of each of its
 * steps, as the epoch's milliseconds, printed beside what each client gave.
 *
 * @module
 */
import { Effect, Stream } from "effect"
import { clients } from "./StandIn.ts"

const at = () => performance.timeOrigin + performance.now()
const stamps: Record<string, number> = { origin: performance.timeOrigin, loaded: at() }

/** The name of what a read failed with. */
const nameOf = (failure: unknown) => failure instanceof Error ? failure.name : typeof failure

process.stdout.write("started\n")
const read = await Effect.runPromise(
  Effect.gen(function*() {
    const [client, promised] = yield* clients(process.argv[2] ?? "")
    stamps["clients"] = at()
    const effect = yield* Stream.runDrain(client.jobs.events("job")).pipe(
      Effect.match({ onFailure: (failure) => failure._tag, onSuccess: () => "none" })
    )
    stamps["effect"] = at()
    const promise = yield* Effect.promise(async () => {
      try {
        for await (const _ of promised.jobs.events("job")) void _
        return "none"
      } catch (failure) {
        return nameOf(failure)
      }
    })
    stamps["promise"] = at()
    return { effect, promise }
  })
)
stamps["printed"] = at()
process.stdout.write(JSON.stringify({ read, stamps }))
