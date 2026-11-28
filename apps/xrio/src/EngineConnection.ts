// SPDX-License-Identifier: AGPL-3.0-only
import type { XrioClient } from "@xrio/sdk/effect"
import { Context, type Effect, Schema } from "effect"
import type { Reads } from "./Settings.ts"

/** No Engine could be reached on the state directory the settings name: none answered, and none could be started. */
export class EngineNotReached extends Schema.TaggedError<EngineNotReached>()("EngineNotReached", {
  /** Why, in words for the person who runs `xrio`, naming the state directory. */
  reason: Schema.String
}) {}

/**
 * How a command reaches the Engine it sends its requests to: a client of
 * the Engine that runs on the state directory the settings `reads` name.
 * A command that runs the Engine in its own process asks for none.
 */
export class EngineConnection extends Context.Service<EngineConnection, {
  readonly connect: (reads: Reads) => Effect.Effect<XrioClient.XrioClient["Service"], EngineNotReached>
}>()("xrio/xrio/EngineConnection") {}
