// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, Exit, Layer, Logger, References, Schema } from "effect"
import { fileURLToPath } from "node:url"
import { Worker, workerData } from "node:worker_threads"
import * as RequestTracing from "../src/RequestTracing.ts"
import { runToEnd } from "./TestProcess.ts"

// What a worker thread of this program is given: that it is one, and its command.
const WorkerData = Schema.Struct({ requestTracingCommand: Schema.String })
const inWorker = Schema.decodeUnknownOption(WorkerData)(workerData)

/**
 * Warns as the Engine does at its start, in this thread, or with
 * `in-worker`, in a worker thread that inherits this one's options; or,
 * with `engine`, a state directory and a browser, starts an Engine on that
 * browser and prints how its start ended. Its log lines go to stderr as
 * JSON, at least `Warn` unless `XRIO_TEST_LOG_LEVEL` names another minimum;
 * it prints `done` once it has done what it was asked.
 */
const program = (command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    if (command === "warn") {
      yield* RequestTracing.warn()
    } else if (command === "in-worker") {
      const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { requestTracingCommand: "warn" } })
      yield* Effect.callback<void>((resume) => {
        worker.once("exit", (code) => resume(code === 0 ? Effect.void : Effect.die(`the worker ended with ${code}`)))
      })
    } else {
      // Loaded here alone, so that the other commands load none of the Engine.
      const { Browser } = yield* Effect.promise(() => import("@xrio-dev/driver"))
      const Engine = yield* Effect.promise(() => import("../src/Engine.ts"))
      const { maxMindDb, temporaryFile } = yield* Effect.promise(() => import("./MaxMindDb.ts"))
      const [stateDirectory = "", executablePath = ""] = args
      const engine = Engine.layer({
        browser: { executablePath, screen: { width: 1, height: 1 }, environment: Browser.environmentFrom(process.env) },
        locationDatabase: yield* temporaryFile(maxMindDb([])),
        stateDirectory,
        allow: []
      })
      const started = yield* Effect.exit(Effect.provide(Effect.void, engine))
      yield* Console.log(Exit.isSuccess(started) ? "started" : "failed")
    }
    if (inWorker._tag === "None") yield* Console.log("done")
  }).pipe(Effect.scoped)

/**
 * Starts that process with Node's own `options` before it and `args` after
 * it, and with `environment` alone, and gives what it printed and its exit
 * code.
 */
export const run = Effect.fn("RequestTracingProcess.run")(function*(
  options: ReadonlyArray<string>,
  args: ReadonlyArray<string>,
  environment: Readonly<Record<string, string>>
) {
  return yield* runToEnd(process.execPath, [...options, fileURLToPath(import.meta.url), ...args], environment)
})

const LogLevel = Schema.Literals(["All", "Trace", "Debug", "Info", "Warn", "Error", "Fatal", "None"])

if (import.meta.main || inWorker._tag === "Some") {
  const [, , command = "", ...args] = process.argv
  const level = Schema.decodeUnknownOption(LogLevel)(process.env["XRIO_TEST_LOG_LEVEL"])
  NodeRuntime.runMain(
    program(inWorker._tag === "Some" ? inWorker.value.requestTracingCommand : command, args).pipe(
      Effect.provideService(References.MinimumLogLevel, level._tag === "Some" ? level.value : "Warn"),
      Effect.provide(Layer.merge(NodeServices.layer, Logger.layer([Logger.withConsoleError(Logger.formatJson)])))
    )
  )
}
