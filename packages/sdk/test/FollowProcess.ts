// SPDX-License-Identifier: MIT
/**
 * A process that, once it has loaded both clients and said so with a line
 * `started`, follows a job's events at the Engine its argument names,
 * through each client, and prints, as JSON, how many events each gave and
 * the name of the error each failed with: so that a test can end a read
 * that does not return in its time, which no timer of the test's own
 * process could do while that read held its thread.
 *
 * @module
 */
import { Effect, Stream } from "effect"
import { clients } from "./StandIn.ts"

/** The name of what a read failed with. */
const nameOf = (failure: unknown) => failure instanceof Error ? failure.name : typeof failure

process.stdout.write("started\n")
const read = await Effect.runPromise(
  Effect.gen(function*() {
    const [client, promised] = yield* clients(process.argv[2] ?? "")
    // Counted as each event comes, so that a failure after some still says how many came before it.
    let given = 0
    const effect = yield* Stream.runForEach(client.jobs.events("job"), () =>
      Effect.sync(() => {
        given += 1
      })).pipe(
        Effect.match({
          onFailure: (failure) => ({ events: given, failure: failure._tag }),
          onSuccess: () => ({ events: given, failure: undefined })
        })
      )
    const promise = yield* Effect.promise(async () => {
      let events = 0
      try {
        for await (const _ of promised.jobs.events("job")) events += 1
        return { events, failure: undefined }
      } catch (failure) {
        return { events, failure: nameOf(failure) }
      }
    })
    return { effect, promise }
  })
)
process.stdout.write(JSON.stringify(read))
