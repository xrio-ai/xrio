// SPDX-License-Identifier: AGPL-3.0-only
/** Checks that a release's signed predecessor keeps all builds already served by the branch. */
import { Effect, Result } from "effect"
import { Argument, Command } from "effect/cli"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import { keptBuildsProblem, openedOf, readFile, refused, runCheck } from "./ListCheck.ts"

const check = Effect.fn("checkPredecessorList")(function*(input: {
  readonly predecessor: string
  readonly branch: string
}) {
  const keys = yield* ReleaseKeys.Trusted
  const predecessor = openedOf("The earlier list", yield* readFile(input.predecessor), keys)
  if (Result.isFailure(predecessor)) return yield* refused(predecessor.failure)
  const branch = openedOf("The list the branch serves now", yield* readFile(input.branch), keys)
  if (Result.isFailure(branch)) return yield* refused(branch.failure)
  const problem = keptBuildsProblem(predecessor.success, branch.success)
  if (problem !== undefined) return yield* refused(problem)
  return undefined
})

const command = Command.make("check-predecessor-list", {
  predecessor: Argument.String("predecessor"),
  branch: Argument.String("branch")
}, check)

/** Checks the two signed lists named on the command line with the release's keys or the fixture's keys. */
export const main = (keys?: ReadonlyArray<ReleaseKeys.TrustedKey>) =>
  runCheck("check-predecessor-list", Command.run(command, { version: "0.0.0" }), keys)

if (import.meta.main) main()
