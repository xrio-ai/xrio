// SPDX-License-Identifier: AGPL-3.0-only
import { Engine } from "@xrio-dev/engine"
import { Cause, Effect } from "effect"
import { randomUUID } from "node:crypto"
import { Internal, toErrorBody, type XrioError } from "xrio-contract"

/**
 * Runs the operation `name`'s `answer` under a new request id, in a span of
 * its own that records the id, as every log line it writes does: so that a
 * trace can be found from the id a client reports. An error it ends with is
 * answered with that id, in the contract's shape at its own status, and a
 * defect as `internal`, its cause logged under the id first. Once the Engine
 * has found its database at a newer release's version, it ends with
 * `engine_outdated` (`Engine.answeringOutdated`), but for a request that
 * stops the Engine (`stopsTheEngine`), answered as ever, so that the older
 * Engine can be stopped; and the answer of one that reports a write it
 * committed, as a job's submission, is kept (`commits`).
 */
export const withRequestId = <A, R>(
  name: string,
  answer: (requestId: string) => Effect.Effect<A, XrioError, R>,
  options: { readonly stopsTheEngine?: boolean; readonly commits?: boolean } = {}
) =>
  Effect.suspend(() => {
    const requestId = randomUUID()
    const answered = answer(requestId).pipe(
      Effect.catchDefect((defect) =>
        Effect.logError("The Engine failed to answer a request", Cause.die(defect)).pipe(
          Effect.andThen(Effect.fail(new Internal({ message: "The Engine failed to answer the request" })))
        )
      )
    )
    return (options.stopsTheEngine === true
      ? answered
      : Engine.answeringOutdated(answered, { commits: options.commits === true })).pipe(
        Effect.withSpan(name, { attributes: { "request.id": requestId } }),
        Effect.mapError((error) => toErrorBody(error, requestId)),
        Effect.annotateLogs({ requestId })
      )
  })
