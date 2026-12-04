// SPDX-License-Identifier: AGPL-3.0-only
// A process that uses Node's `node:ffi` as the Engine does, or bare, so that
// a test can run it on a Node, or with Node's options, of its choosing, and
// read what it printed and what Node wrote to its standard error.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, Exit, Option, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { isBuiltin } from "node:module"
import { fileURLToPath } from "node:url"
import * as Guard from "../src/Guard.ts"
import * as Relay from "../src/Relay.ts"
import * as SocketCalls from "../src/SocketCalls.ts"

/**
 * What the process does: `relay` builds a Relay as an Engine does as it
 * starts; `calls` makes the calls of this system ready, from a library that
 * cannot be opened, so that only `node:ffi` loads; `bare` loads `node:ffi`
 * as any program would.
 */
export type FfiUse = "relay" | "calls" | "bare"

/**
 * Whether this Node has `node:ffi`, which Node 26.1 added, read without
 * loading it, so without the warning a load prints.
 */
export const hasFfi = isBuiltin("node:ffi")

/** What the process prints: how what it did ended, with the error's tag and message when it failed. */
const Printed = Schema.fromJsonString(Schema.Struct({
  _tag: Schema.String,
  message: Schema.optional(Schema.String)
}))

const ended = (exit: Exit.Exit<unknown, { readonly _tag: string; readonly message: string }>) =>
  Exit.isSuccess(exit) ? { _tag: "Done" } : Option.match(Exit.findErrorOption(exit), {
    onNone: () => ({ _tag: "Defect" }),
    onSome: (error) => ({ _tag: error._tag, message: error.message })
  })

const main = (mode: FfiUse) =>
  Effect.gen(function*() {
    const exit = mode === "relay"
      ? yield* Effect.exit(
        Effect.scoped(Relay.make()).pipe(
          Effect.provide([Guard.layer({ allow: [] }), NodeServices.layer])
        )
      )
      : mode === "calls"
      ? yield* Effect.exit(SocketCalls.libproc("/nonexistent/libproc.dylib"))
      : yield* Effect.exit(Effect.sync(() => process.getBuiltinModule("node:ffi")))
    yield* Console.log(yield* Schema.encodeEffect(Printed)(ended(exit)))
  })

const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

/**
 * Runs that process in `mode`, started with `nodeOptions` before its file,
 * and gives what it printed, with its exit code and standard error.
 */
export const run = Effect.fn("FfiProcess.run")(function*(mode: FfiUse, nodeOptions: ReadonlyArray<string> = []) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [...nodeOptions, fileURLToPath(import.meta.url), mode])
  )
  const [stdout, stderr, exitCode] = yield* Effect.all([text(handle.stdout), text(handle.stderr), handle.exitCode], {
    concurrency: 3
  })
  return { printed: Schema.decodeOption(Printed)(stdout.trim()), exitCode, stderr }
}, Effect.scoped)

const isMode = (mode: string | undefined): mode is FfiUse => mode === "relay" || mode === "calls" || mode === "bare"

if (import.meta.main) {
  const mode = process.argv[2]
  if (isMode(mode)) NodeRuntime.runMain(main(mode))
}
