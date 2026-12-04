// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Writes the driver's protocol types from their definitions, or, with `--check`,
 * fails when the committed file differs from what it would write:
 *
 *   node scripts/generate-protocol.ts [--check]
 */
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect } from "effect"
import { fileURLToPath } from "node:url"
import { runProtocolGeneration } from "./ProtocolGeneration.ts"

NodeRuntime.runMain(
  runProtocolGeneration(process.argv.slice(2), fileURLToPath(new URL("..", import.meta.url))).pipe(
    Effect.provide(NodeServices.layer)
  )
)
