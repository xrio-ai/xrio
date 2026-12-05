// SPDX-License-Identifier: MIT
/**
 * A process that, once it has loaded both clients and said so with a line
 * `started`, follows a job's events at the Engine its first argument names,
 * the control, and says so with a line `control` and the time that took, in
 * milliseconds, as it measured it; then follows them at the Engine its second
 * argument names, through each client, and prints, as JSON, how many events
 * each gave there and the name of the error each failed with: so that a test
 * can end a read that does not return in a time measured against the
 * control's, which no timer of the test's own process could do while that
 * read held its thread.
 *
 * @module
 */
import { Effect, Stream } from "effect"
import { clients } from "./StandIn.ts"

/** The name of what a read failed with. */
const nameOf = (failure: unknown) => failure instanceof Error ? failure.name : typeof failure

/** How many events each client gave of a follow at `url`, and the name of what each failed with. */
const followed = (url: string) =>
  Effect.gen(function*() {
    const [client, promised] = yield* clients(url)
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

process.stdout.write("started\n")
// Timed here, so that the test reads the control's time whenever its lines reach it.
const controlBegan = performance.now()
await Effect.runPromise(followed(process.argv[2] ?? ""))
process.stdout.write(`control ${Math.ceil(performance.now() - controlBegan)}\n`)
process.stdout.write(JSON.stringify(await Effect.runPromise(followed(process.argv[3] ?? ""))))
