// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What the driver's generators share: reading their command line, and either writing the files they
 * generate or, given `--check`, comparing the committed files with what they would write, so that CI fails
 * on a hand edit of a generated file.
 */
import { Effect, FileSystem, Path, Schema } from "effect"
import { Buffer } from "node:buffer"

/** Whether a generator writes its files, or only checks that the committed ones are what it would write. */
export type GeneratorMode = "write" | "check"

/** A file a generator writes: its path, and the text it holds. */
export interface GeneratedFile {
  readonly path: string
  readonly content: string
}

/** A committed generated file differs from what its generator writes. */
export class GeneratedFileMismatch extends Schema.TaggedError<GeneratedFileMismatch>()("GeneratedFileMismatch", {
  path: Schema.String,
  command: Schema.String
}) {
  override get message(): string {
    return `${this.path} differs from what its generator writes: run ${this.command}`
  }
}

/** Reads a generator's arguments: none to write its files, `--check` alone to check them. */
export const decodeGeneratorMode = Effect.fn("GeneratedFiles.decodeMode")(function*(
  argumentsValues: ReadonlyArray<string>
) {
  const flags = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Literal("--check")).check(Schema.isMaxLength(1))
  )(argumentsValues)
  const mode: GeneratorMode = flags.length === 1 ? "check" : "write"
  return mode
})

/**
 * Writes `files`, or in `check` mode writes nothing and fails on the first committed file that differs from
 * its content, naming `command`, the one that writes them again.
 */
export const writeOrCheckGeneratedFiles = Effect.fn("GeneratedFiles.writeOrCheck")(function*(
  mode: GeneratorMode,
  files: ReadonlyArray<GeneratedFile>,
  command: string
) {
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const write = (file: GeneratedFile) =>
    fileSystem.makeDirectory(path.dirname(file.path), { recursive: true }).pipe(
      Effect.andThen(fileSystem.writeFileString(file.path, file.content))
    )
  // Compared as bytes: reading the file as text would drop a byte order mark the generator never writes.
  const check = (file: GeneratedFile) =>
    fileSystem.readFile(file.path).pipe(
      Effect.flatMap((committed) =>
        Buffer.from(committed).equals(Buffer.from(file.content, "utf8"))
          ? Effect.void
          : Effect.fail(new GeneratedFileMismatch({ path: file.path, command }))
      )
    )
  return yield* Effect.forEach(files, mode === "write" ? write : check, { discard: true })
})
