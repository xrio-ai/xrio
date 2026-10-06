// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Persona } from "@xrio/contract"
import { Console, Effect, FileSystem, Schema } from "effect"
import { fileURLToPath } from "node:url"
import { generatePersonaNative } from "./PersonaNativeGeneration.ts"

class GeneratedPersonaMismatch
  extends Schema.TaggedError<GeneratedPersonaMismatch>()("GeneratedPersonaMismatch", { path: Schema.String })
{}

const generate = Effect.fn("PersonaNativeGeneration.write")(function*() {
  const argumentsValues = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Literal("--check")).check(Schema.isMaxLength(1))
  )(process.argv.slice(2))
  const artifacts = yield* generatePersonaNative(Persona)
  const fs = yield* FileSystem.FileSystem
  const directory = fileURLToPath(new URL("../../../browser/xrio/common/", import.meta.url))
  if (argumentsValues.length === 0) yield* fs.makeDirectory(directory, { recursive: true })
  const files: ReadonlyArray<readonly [string, string]> = [["persona.h", artifacts.header], [
    "persona.cc",
    artifacts.source
  ]]
  for (const [name, content] of files) {
    const path = `${directory}${name}`
    if (argumentsValues.length === 0) yield* fs.writeFileString(path, content)
    else if ((yield* fs.readFileString(path)) !== content) return yield* new GeneratedPersonaMismatch({ path })
  }
  return yield* Console.log(`Native Persona definition ${artifacts.schemaIdentity}`)
})

NodeRuntime.runMain(generate().pipe(Effect.provide(NodeServices.layer)))
