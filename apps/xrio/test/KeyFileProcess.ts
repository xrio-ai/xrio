// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Storage } from "@xrio-dev/engine"
import { Console, Effect, FileSystem, Layer } from "effect"
import { execFileSync } from "node:child_process"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import * as KeyFile from "../src/KeyFile.ts"

/**
 * The key `KeyFile.ensure` gives in `stateDirectory` once it is opened as the
 * Engine's Storage opens it, as for an Engine.
 */
export const ensureOpened = (stateDirectory: string, options?: KeyFile.KeyFileOptions) =>
  Effect.flatMap(Storage.openStateDirectory(stateDirectory), (opened) => KeyFile.ensure(opened, options))

/**
 * A process that starts on the key file of the state directory its first
 * argument names, its check seeing `checked.key` beside it in the key file's
 * place, as when the place changes between the check and the open, and
 * prints why it was refused, or `key` when it was not. Its own process, so
 * that a test can end it if the start waits, as a blocking open of a named
 * pipe would, past any interruption.
 */
const main = Effect.gen(function*() {
  const outcome = yield* Effect.match(ensureOpened(process.argv[2] ?? ""), {
    onFailure: (error) => `refused: ${error.reason}`,
    onSuccess: () => "key"
  })
  yield* Console.log(outcome)
})

/**
 * Node's services, with `change` laid over the machine's file system: for a
 * case that needs a step of it to fail, or to happen as another process
 * would make it.
 */
export const fileSystemWith = (change: (real: FileSystem.FileSystem) => Partial<FileSystem.FileSystem>) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (real) => FileSystem.FileSystem.of({ ...real, ...change(real) }))
  ).pipe(Layer.provideMerge(NodeServices.layer))

/**
 * Node's services, but for the check of a key file's place, which sees
 * `checked.key` beside it instead, as when the place changes between the
 * check and the open.
 */
export const checkSeesAnother = fileSystemWith((real) => ({
  lstat: (path) => path.endsWith(`/${KeyFile.fileName}`) ? real.lstat(`${dirname(path)}/checked.key`) : real.lstat(path)
}))

/**
 * Runs this process on `stateDirectory` and gives what it printed. It is
 * killed after 10 s by SIGKILL, which no handler can catch: a SIGTERM would
 * only interrupt its start, which waits for an open to return. The wait
 * blocks the calling thread.
 */
export const run = (stateDirectory: string) =>
  Effect.try(() =>
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), stateDirectory], {
      timeout: 10_000,
      killSignal: "SIGKILL",
      encoding: "utf8"
    })
  )

if (import.meta.main) {
  NodeRuntime.runMain(main.pipe(Effect.provide(checkSeesAnother)))
}
