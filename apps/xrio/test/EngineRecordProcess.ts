// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Deferred, Duration, Effect } from "effect"
import { type ChildProcess, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import * as EngineProof from "../src/EngineProof.ts"
import * as EngineRecord from "../src/EngineRecord.ts"
import * as ProcessState from "../src/ProcessState.ts"

/**
 * A process that holds the state directory its first argument names, as an
 * Engine does, writes the record `{ pid, url }` with the URL its second
 * argument gives, or with no URL when that argument is `none`, as an Engine in
 * server mode on one address off loopback writes it, and what an Engine writes
 * of its own process (`ProcessState.ownIdentity`), and an id of its instance,
 * as an Engine makes one (`EngineProof.newInstance`), prints `held`, and then
 * waits until it is ended: a stand-in for an Engine that a test can stop by
 * SIGKILL, as the system stops one. Given a number of milliseconds as its
 * third argument, it exits with 2 that long after it has written its record,
 * as an Engine that fails once it holds the state directory; given `when:`
 * and a path instead, it exits with 2 once a file is at that path, so that a
 * test that writes the file orders the exit after what it waits for, or with
 * 3 once the folder that path is in is gone, so that a case that ended
 * without writing it, its folder removed, leaves no holder waiting; a third
 * argument that is neither, as the `serve` the finder adds to its command, is
 * ignored. Refused, it prints why.
 */
const main = Effect.gen(function*() {
  const stateDirectory = process.argv[2] ?? ""
  yield* EngineRecord.hold(stateDirectory)
  const url = process.argv[3] ?? "http://127.0.0.1:1"
  yield* EngineRecord.publish(stateDirectory, {
    pid: process.pid,
    ...(url === "none" ? {} : { url }),
    ...(yield* ProcessState.ownIdentity()),
    instance: EngineProof.newInstance()
  })
  yield* Console.log("held")
  const exitsWhen = process.argv[4]?.startsWith("when:") === true ? process.argv[4].slice("when:".length) : undefined
  if (exitsWhen !== undefined) {
    while (!existsSync(exitsWhen)) {
      if (!existsSync(dirname(exitsWhen))) return yield* Effect.sync(() => process.exit(3))
      yield* Effect.sleep(Duration.millis(10))
    }
    return yield* Effect.sync(() => process.exit(2))
  }
  const exitsAfter = Number(process.argv[4] ?? "")
  if (exitsAfter > 0) {
    yield* Effect.sleep(Duration.millis(exitsAfter))
    return yield* Effect.sync(() => process.exit(2))
  }
  return yield* Effect.never
}).pipe(
  Effect.scoped,
  Effect.catch((error) => Console.log(`refused: ${error._tag}`))
)

/** This file, which a test runs as a process of its own. */
export const path = fileURLToPath(import.meta.url)

/**
 * Starts this process on `stateDirectory`, with `url` and `exits` as its
 * second and third arguments when given, and gives it once it has printed
 * its first line, with that line. It is killed by SIGKILL when the scope
 * closes, if it still runs, whether or not that line has come, and waited
 * for until it has ended.
 */
export const start = (stateDirectory: string, url?: string, exits?: string) =>
  Effect.flatMap(
    spawned([path, stateDirectory, ...(url === undefined ? [] : [url]), ...(exits === undefined ? [] : [exits])]),
    ({ child, firstLine }) => Effect.map(Deferred.await(firstLine), (line) => ({ child, line }))
  )

/**
 * Starts Node with `args`, and gives the process with its first line to come,
 * or its death if it exits before printing one. Its SIGKILL on the scope's
 * close, and the wait for its end, is registered as it starts, and the wait for that line is the
 * caller's, so that a limit on the wait can cut it off and a process that
 * never prints is still ended.
 */
export const spawned = (args: ReadonlyArray<string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const firstLine = Deferred.makeUnsafe<string>()
      const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"] })
      createInterface({ input: child.stdout }).once("line", (line) => {
        Deferred.doneUnsafe(firstLine, Effect.succeed(line))
      })
      child.once("exit", (code) => {
        Deferred.doneUnsafe(firstLine, Effect.die(`the process exited with ${code} before it printed a line`))
      })
      return { child, firstLine }
    }),
    // Waited for, so that the folders the scope removes after it are no longer held open by it: Windows removes no
    // folder a running process holds a file open in.
    ({ child }) => kill(child)
  )

/** Waits until `child` has ended, however it ended. */
export const exited = (child: ChildProcess) =>
  Effect.callback<void>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) return resume(Effect.void)
    child.once("exit", () => resume(Effect.void))
  })

/** Ends `child` by SIGKILL, as the system ends a process, and waits until it has ended. */
export const kill = (child: ChildProcess) =>
  Effect.callback<void>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) return resume(Effect.void)
    child.once("exit", () => resume(Effect.void))
    child.kill("SIGKILL")
  })

if (import.meta.main) {
  NodeRuntime.runMain(main.pipe(Effect.provide(NodeServices.layer)))
}
