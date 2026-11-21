// SPDX-License-Identifier: AGPL-3.0-only
import { Cause, Clock, Effect, Queue, Stream } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import type { Transport } from "./Connection.ts"
import { CdpConnectionClosed } from "./Errors.ts"
import { decodeMessages, encodeMessage } from "./Framing.ts"

/**
 * The file descriptors Chrome uses with `--remote-debugging-pipe`: it reads
 * commands from 3 and writes answers and events to 4.
 */
export const commandFd = 3
export const eventFd = 4

/**
 * A transport over the pipes of a browser started with
 * `--remote-debugging-pipe`. Messages are written by a single fiber, in the
 * order they were sent, until the scope closes or writing fails; one whose
 * deadline has passed by its turn, once it is encoded, is dropped. After
 * that, sending fails at once instead of waiting for answers that cannot
 * come.
 */
export const make = Effect.fn("PipeTransport.make")(function*(handle: ChildProcessSpawner.ChildProcessHandle) {
  const outgoing = yield* Queue.unbounded<{ readonly message: string; readonly deadline: number | undefined }>()

  yield* Stream.fromQueue(outgoing).pipe(
    // One at a time, so that each message's deadline is read at its turn, once the one before has been written.
    Stream.rechunk(1),
    Stream.map(({ message, deadline }) => ({ bytes: encodeMessage(message), deadline })),
    // A message whose deadline passed while it waited, or while it was encoded, is dropped: its command has
    // already timed out. It is read last before the write, which nothing else then precedes.
    Stream.filterEffect(({ deadline }) =>
      deadline === undefined ? Effect.succeed(true) : Effect.map(Clock.currentTimeMillis, (now) => now < deadline)
    ),
    Stream.map(({ bytes }) => bytes),
    Stream.run(handle.getInputFd(commandFd)),
    // Interruption is the normal end, when the scope closes.
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning("Writing to the browser failed", cause)
    ),
    Effect.ensuring(Queue.shutdown(outgoing)),
    Effect.forkScoped
  )
  // Also needed when the scope closes before the writer has started, because
  // a fiber interrupted before its first step runs no `ensuring`.
  yield* Effect.addFinalizer(() => Queue.shutdown(outgoing))

  const transport: Transport = {
    incoming: (limitOf, heard, recheckWith) =>
      decodeMessages(limitOf, heard, recheckWith)(handle.getOutputFd(eventFd)).pipe(
        Stream.mapError((error) => new CdpConnectionClosed({ reason: `The browser pipe failed: ${error.message}` }))
      ),
    send: (message, deadline) =>
      Queue.offer(outgoing, { message, deadline }).pipe(
        Effect.flatMap((accepted) =>
          accepted ? Effect.void : Effect.fail(new CdpConnectionClosed({ reason: "The browser pipe is closed" }))
        )
      )
  }
  return transport
})
