// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect } from "effect"
import type { TestProject } from "vitest/node"
import { askBuild, setupLogFile } from "./NoPersona.ts"

/** How the setup asks a build, at its path, for its answer, keeping its stderr in the file given. */
type Ask = (executablePath: string, logFile?: string) => Effect.Effect<string | undefined>

/**
 * Asks the build at `executablePath` with `ask`, and provides its answer to
 * `project`'s files, as `buildPersonaAnswer`, which `PersonaSkips.ts` reads;
 * null when no build is named, or `ask` gives no answer.
 */
export const provideBuildAnswer = async (
  project: Pick<TestProject, "name" | "provide">,
  executablePath: string | undefined,
  ask: Ask
): Promise<void> => {
  const answer = executablePath === undefined ? undefined : await Effect.runPromise(
    ask(executablePath, setupLogFile(project.name))
  )
  project.provide("buildPersonaAnswer", answer ?? null)
}

/**
 * The parity and Persona projects' setup, run once for each before its
 * files: asks the build named by `XRIO_BROWSER_PATH` for a Session with a
 * Persona, and gives the files its answer. Without a build named it asks
 * nothing, and the projects' launchers fail their cases, as they did before.
 */
export const setup = (project: Pick<TestProject, "name" | "provide">): Promise<void> =>
  provideBuildAnswer(
    project,
    process.env["XRIO_BROWSER_PATH"],
    (executablePath, logFile) => askBuild(executablePath, logFile).pipe(Effect.provide(NodeServices.layer))
  )
