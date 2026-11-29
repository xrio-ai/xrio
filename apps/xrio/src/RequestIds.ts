// SPDX-License-Identifier: AGPL-3.0-only
import { Internal, toErrorBody, type XrioError } from "@xrio/contract"
import { Cause, Effect } from "effect"
import { randomUUID } from "node:crypto"

/**
 * Runs the operation `name`'s `answer` under a new request id, in a span of
 * its own that records the id, as every log line it writes does: so that a
 * trace can be found from the id a client reports. An error it ends with is
 * answered with that id, in the contract's shape at its own status, and a
 * defect as `internal`, its cause logged under the id first.
 */
export const withRequestId = <A, R>(name: string, answer: (requestId: string) => Effect.Effect<A, XrioError, R>) =>
  Effect.suspend(() => {
    const requestId = randomUUID()
    return answer(requestId).pipe(
      Effect.catchDefect((defect) =>
        Effect.logError("The Engine failed to answer a request", Cause.die(defect)).pipe(
          Effect.andThen(Effect.fail(new Internal({ message: "The Engine failed to answer the request" })))
        )
      ),
      Effect.withSpan(name, { attributes: { "request.id": requestId } }),
      Effect.mapError((error) => toErrorBody(error, requestId)),
      Effect.annotateLogs({ requestId })
    )
  })
