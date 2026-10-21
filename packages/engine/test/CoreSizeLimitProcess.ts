// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, FileSystem, Layer, Logger, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { existsSync, readFileSync } from "node:fs"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as CoreSizeLimit from "../src/CoreSizeLimit.ts"

/** A core size limit as `soft hard`, such as `1 1` or `0 unlimited`. */
export const shown = (limit: CoreSizeLimit.Limit | undefined) =>
  limit === undefined ? "none" : `${limit.soft} ${limit.hard}`

/** This process's core size limit, on Linux; none elsewhere. */
export const ownLimit = process.platform === "linux"
  ? CoreSizeLimit.limitIn(readFileSync("/proc/self/limits", "utf8"))
  : undefined

/** Where `prlimit` is on this process's `PATH`, if it is there. */
export const prlimit = (process.env["PATH"] ?? "").split(delimiter).map((directory) => join(directory, "prlimit"))
  .find((path) => existsSync(path))

/**
 * A process that lowers its core size limit as the Engine does, writing its
 * log lines to stderr as JSON, then prints the limit it has.
 */
const main = Effect.gen(function*() {
  yield* CoreSizeLimit.lower()
  const limits = yield* (yield* FileSystem.FileSystem).readFileString("/proc/self/limits")
  yield* Console.log(shown(CoreSizeLimit.limitIn(limits)))
})

const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

/**
 * Starts that process with its core size limit first set to `start`,
 * `soft:hard` as `prlimit --core` takes it, by the `prlimit` this process
 * finds, and with `environment` alone, whose `PATH` decides whether that
 * process finds one. Returns the limit it ended with and its stderr.
 */
export const run = Effect.fn("CoreSizeLimitProcess.run")(function*(
  start: string,
  environment: Readonly<Record<string, string>>
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make(
      prlimit ?? "prlimit",
      [`--core=${start}`, "--", process.execPath, fileURLToPath(import.meta.url)],
      { env: environment, extendEnv: false }
    )
  )
  const [stdout, stderr] = yield* Effect.all([text(handle.stdout), text(handle.stderr)], { concurrency: 2 })
  return { limit: stdout.trim(), stderr }
}, Effect.scoped)

if (import.meta.main) {
  NodeRuntime.runMain(
    main.pipe(
      Effect.provide(Layer.merge(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)])))
    )
  )
}
