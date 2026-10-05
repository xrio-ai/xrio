// SPDX-License-Identifier: AGPL-3.0-only
import { Cause, Effect, Queue, Sink, Stream } from "effect"
import type { Transport } from "./Connection.ts"
import { CdpConnectionClosed } from "./Errors.ts"
import { decodeMessages, encodeMessage } from "./Framing.ts"

/**
 * The file descriptors Chrome uses with `--remote-debugging-pipe`: it reads
 * commands from 3 and writes answers and events to 4.
 */
export const commandFd = 3
export const eventFd = 4

/** The browser's two private CDP pipes, independent of its process owner. */
export interface Pipes<E extends { readonly message: string }> {
  readonly commands: Sink.Sink<void, Uint8Array, never, E>
  readonly events: Stream.Stream<Uint8Array, E>
}

/**
 * A transport over the pipes of a browser started with
 * `--remote-debugging-pipe`. Messages are written by a single fiber, in the
 * order they were sent, until the scope closes or writing fails. After that,
 * sending fails at once instead of waiting for answers that cannot come.
 */
export const make = Effect.fn("PipeTransport.make")(function*<E extends { readonly message: string }>(pipes: Pipes<E>) {
  const outgoing = yield* Queue.unbounded<string>()

  yield* Stream.fromQueue(outgoing).pipe(
    Stream.map(encodeMessage),
    Stream.run(pipes.commands),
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
    incoming: decodeMessages(pipes.events).pipe(
      Stream.mapError((error) => new CdpConnectionClosed({ reason: `The browser pipe failed: ${error.message}` }))
    ),
    send: (message) =>
      Queue.offer(outgoing, message).pipe(
        Effect.flatMap((accepted) =>
          accepted ? Effect.void : Effect.fail(new CdpConnectionClosed({ reason: "The browser pipe is closed" }))
        )
      )
  }
  return transport
})
