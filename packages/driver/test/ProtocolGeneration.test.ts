// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, FileSystem, Path, Schema } from "effect"
import { fileURLToPath } from "node:url"
import { GeneratedFileMismatch } from "../scripts/GeneratedFiles.ts"
import { runProtocolGeneration } from "../scripts/ProtocolGeneration.ts"

const packageDirectory = fileURLToPath(new URL("..", import.meta.url))
const definitions = ["browser_protocol.json", "js_protocol.json", "xrio_protocol.json"]
const generatedFile = ["src", "generated", "protocol.ts"]

/**
 * A copy of the package's protocol definitions and committed types in a folder of the test's own, with
 * `edit` applied to the copy of `file`, so that a case can change either without touching the repository.
 */
const copyOfPackage = Effect.fn("copyOfPackage")(function*(file: string, edit: (text: string) => string) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-protocol-" })
  yield* fileSystem.makeDirectory(path.join(directory, "protocol"))
  yield* fileSystem.makeDirectory(path.join(directory, "src", "generated"), { recursive: true })
  for (const relative of [...definitions.map((name) => path.join("protocol", name)), path.join(...generatedFile)]) {
    const text = yield* fileSystem.readFileString(path.join(packageDirectory, relative))
    if (relative === file && edit(text) === text) return yield* Effect.die(`the edit of ${file} changed nothing`)
    yield* fileSystem.writeFileString(path.join(directory, relative), relative === file ? edit(text) : text)
  }
  return { directory, output: path.join(directory, ...generatedFile) }
})

/** Runs the check on a copy, which must fail naming the copy's types and leave their bytes as they were. */
const expectMismatch = Effect.fn("expectMismatch")(function*(directory: string, output: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const before = yield* fileSystem.readFile(output)
  const error = yield* Effect.flip(runProtocolGeneration(["--check"], directory))
  assert.instanceOf(error, GeneratedFileMismatch)
  assert.strictEqual(error.path, output)
  assert.include(error.message, output)
  assert.deepStrictEqual(yield* fileSystem.readFile(output), before)
})

const committedTypes = Effect.gen(function*() {
  const path = yield* Path.Path
  return yield* (yield* FileSystem.FileSystem).readFileString(path.join(packageDirectory, ...generatedFile))
})

layer(NodeServices.layer, { excludeTestServices: true })("runProtocolGeneration", (it) => {
  it.effect("finds the committed types equal to what their definitions generate", () =>
    runProtocolGeneration(["--check"], packageDirectory))

  it.effect.each(
    [
      ["its license line", (text: string) =>
        text.replace(
          "// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause\n",
          "// SPDX-License-Identifier: AGPL-3.0-only\n"
        )],
      ["a type", (text: string) => text.replace("readonly sessionId?: string", "readonly sessionId?: number")],
      // Read as text, the file would lose the mark and equal what the generator writes.
      ["a byte order mark", (text: string) => `\uFEFF${text}`]
    ] as const
  )(
    "with --check, fails on a hand edit of %s in the committed types and writes nothing",
    ([, edit]) =>
      Effect.gen(function*() {
        const path = yield* Path.Path
        const { directory, output } = yield* copyOfPackage(path.join(...generatedFile), edit)
        yield* expectMismatch(directory, output)
      })
  )

  it.effect("with --check, fails when a definition changes what the types would be, and writes nothing", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const { directory, output } = yield* copyOfPackage(
        path.join("protocol", "xrio_protocol.json"),
        (text) => text.replace("Commands for the Sessions of Xrio's Engine.", "Commands of the Engine.")
      )
      yield* expectMismatch(directory, output)
    }))

  it.effect("without --check, writes the types their definitions generate", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const { directory, output } = yield* copyOfPackage(path.join(...generatedFile), (text) => `${text}// edited\n`)
      yield* runProtocolGeneration([], directory)
      assert.strictEqual(yield* (yield* FileSystem.FileSystem).readFileString(output), yield* committedTypes)
    }))

  it.effect("without --check, makes the folder of the types when it is missing", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { directory, output } = yield* copyOfPackage(path.join(...generatedFile), (text) => `${text}// edited\n`)
      yield* fileSystem.remove(path.join(directory, "src"), { recursive: true })
      yield* runProtocolGeneration([], directory)
      assert.strictEqual(yield* fileSystem.readFileString(output), yield* committedTypes)
    }))

  it.effect("refuses any argument but --check, and writes nothing", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { directory, output } = yield* copyOfPackage(path.join(...generatedFile), (text) => `${text}// edited\n`)
      const edited = yield* fileSystem.readFileString(output)
      for (const argumentsValues of [["--chek"], ["--check", "--check"]]) {
        assert.instanceOf(yield* Effect.flip(runProtocolGeneration(argumentsValues, directory)), Schema.SchemaError)
      }
      assert.strictEqual(yield* fileSystem.readFileString(output), edited)
    }))
})
