// SPDX-License-Identifier: AGPL-3.0-only
// A process that reads an entry's owner and list as the Engine does, or opens a state
// directory, so that a test can run it with Node's options of its choosing,
// as with node:ffi turned off, and read how it ended.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, Exit, Option, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { fileURLToPath } from "node:url"
import * as AccessList from "../src/AccessList.ts"
import * as Storage from "../src/Storage.ts"

/**
 * What the process does with the folder it is given: `read` reads its kind,
 * owner and list (`AccessList.readEntry`); `open` opens it as a state
 * directory, as an Engine does as it starts (`Storage.openStateDirectory`).
 */
type OwnerUse = "read" | "open"

/** What the process prints: how what it did ended, with the error's tag and reason when it failed. */
const Printed = Schema.fromJsonString(Schema.Struct({
  _tag: Schema.String,
  reason: Schema.optional(Schema.String)
}))

const main = (mode: OwnerUse, folder: string) =>
  Effect.gen(function*() {
    const done: Effect.Effect<unknown, AccessList.AccessListUnavailable | Storage.StorageUnavailable> = mode === "read"
      ? AccessList.readEntry(folder)
      : Storage.openStateDirectory(folder).pipe(Effect.provide(NodeServices.layer))
    const exit = yield* Effect.exit(done)
    const printed = Exit.isSuccess(exit) ? { _tag: "Done" } : Option.match(Exit.findErrorOption(exit), {
      onNone: () => ({ _tag: "Defect" }),
      onSome: (error) => ({ _tag: error._tag, reason: error.reason })
    })
    process.stdout.write(`${yield* Schema.encodeEffect(Printed)(printed)}\n`)
  })

/**
 * Runs that process in `mode` on `folder`, started with `nodeOptions` before
 * its file, and gives what it printed, with its exit code.
 */
export const run = Effect.fn("OwnerProcess.run")(function*(
  mode: OwnerUse,
  folder: string,
  nodeOptions: ReadonlyArray<string> = []
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [...nodeOptions, fileURLToPath(import.meta.url), mode, folder])
  )
  const [stdout, exitCode] = yield* Effect.all([
    handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
    handle.exitCode
  ], { concurrency: 2 })
  return { printed: Schema.decodeOption(Printed)(stdout.trim()), exitCode }
}, Effect.scoped)

if (import.meta.main) {
  const [mode, folder] = process.argv.slice(2)
  if ((mode === "read" || mode === "open") && folder !== undefined) await Effect.runPromise(main(mode, folder))
}
