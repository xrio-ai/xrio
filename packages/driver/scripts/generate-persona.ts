// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Writes the browser's native Persona definition from the Persona schema, or, with `--check`,
 * fails when the committed files differ from what it would write:
 *
 *   node scripts/generate-persona.ts [--check]
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect } from "effect"
import { fileURLToPath } from "node:url"
import { runPersonaGeneration } from "./PersonaNativeGeneration.ts"

NodeRuntime.runMain(
  runPersonaGeneration(
    process.argv.slice(2),
    fileURLToPath(new URL("../../../browser/xrio/common/", import.meta.url))
  ).pipe(Effect.provide(NodeServices.layer))
)
