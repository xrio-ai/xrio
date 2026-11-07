// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Schema } from "effect"
import { connect, type NetConnectOpts, type Socket } from "node:net"
import { networkInterfaces } from "node:os"

/** The parity harness cannot run: a browser is not named, or the network is not isolated. */
export class ReferenceSetupError extends Schema.TaggedError<ReferenceSetupError>()("ReferenceSetupError", {
  message: Schema.String
}) {}

/**
 * The executable a variable names. The harness fails without it rather than
 * skip, since a run that compared nothing must not pass.
 */
export const executable = (variable: string, what: string) => {
  const path = process.env[variable]
  return path === undefined || path === ""
    ? Effect.fail(new ReferenceSetupError({ message: `Name ${what} in ${variable}` }))
    : Effect.succeed(path)
}

/**
 * Fails unless the harness runs in a network namespace with loopback alone,
 * as `tests/reference/isolated.sh` makes one. A BrowserContext's proxy does
 * not hold a browser's own background requests, so without it they could
 * leave the host, and answers from outside could reach the comparison.
 */
export const checkIsolated = Effect.fn("Setup.checkIsolated")(function*() {
  const names = Object.keys(networkInterfaces())
  if (names.length === 1 && names[0] === "lo") return names
  return yield* new ReferenceSetupError({
    message: `The parity harness runs only in a network namespace with loopback alone, and this one has ${
      names.join(", ")
    }: run it through tests/reference/isolated.sh`
  })
})

/**
 * Fails a case with why its client failed. With no listener, the error would be
 * an uncaught exception, which Vitest reports apart from the case and which fails
 * the whole run, while the case waits for its timeout.
 */
export const clientFailed = (why: string) =>
  Effect.fail(new ReferenceSetupError({ message: `A client failed: ${why}` }))

/**
 * A connection that sends `request`, once its answer starts. Its listeners go
 * then, so that a later error is an uncaught exception, which fails the run.
 */
export const answered = Effect.fn("Setup.answered")(function*(to: NetConnectOpts, request: string) {
  return yield* Effect.callback<Socket, ReferenceSetupError>((resume) => {
    const socket = connect(to, () => socket.write(request))
    const onError = (error: Error) => resume(clientFailed(error.message))
    const onClose = () => resume(clientFailed("it closed before its answer"))
    socket.once("error", onError)
    socket.once("close", onClose)
    socket.once("data", () => {
      socket.off("error", onError)
      socket.off("close", onClose)
      resume(Effect.succeed(socket))
    })
  })
})
