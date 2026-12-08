// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { personasHere } from "@xrio-dev/engine/test/Presenting"
import { Effect } from "effect"
import type { TestProject } from "vitest/node"
import { askBuild, setupLogFile, skipReason } from "./NoPersona.ts"

/**
 * The parity and Persona projects' setup, run once before their files: asks
 * the build named by `XRIO_BROWSER_PATH` for a Session with a Persona, and
 * gives the files its refusal of any Persona, the reason their cases that
 * need one skip. Where the Engine presents Personas (`personasHere`, Linux),
 * that refusal fails the run here instead (`skipReason`). Without a build
 * named it asks nothing, and the projects' launchers fail their cases, as
 * they did before.
 */
export const setup = async (project: TestProject): Promise<void> => {
  const executablePath = process.env["XRIO_BROWSER_PATH"]
  const answer = executablePath === undefined ? undefined : await Effect.runPromise(
    askBuild(executablePath, setupLogFile(project.name)).pipe(Effect.provide(NodeServices.layer))
  )
  project.provide("buildAppliesNoPersona", skipReason(answer, personasHere) ?? null)
}
