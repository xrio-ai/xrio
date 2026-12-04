// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { endsWithin, idleProcess, startOf } from "@xrio-dev/driver/test/Processes"
import { Effect, FileSystem } from "effect"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

/** The shell functions the test scripts signal through. */
const library = fileURLToPath(new URL("process-start.sh", import.meta.url))

/** Runs the library's function `name` with `args` in a shell of its own, and gives its exit status. */
const run = (name: string, ...args: ReadonlyArray<string>) =>
  spawnSync("bash", ["-c", `source "$0" && ${name} "$@"`, library, ...args], { encoding: "utf8" }).status

// On Linux, the one platform whose starts the library reads.
describe.skipIf(process.platform !== "linux")("the test scripts' process-start.sh", () => {
  it.effect("gives a process's start as the driver's tests read it", () =>
    Effect.scoped(Effect.gen(function*() {
      const child = yield* idleProcess()
      const pid = child.pid ?? 0
      const read = spawnSync("bash", ["-c", "source \"$0\" && start_of \"$1\"", library, String(pid)], {
        encoding: "utf8"
      })
      assert.strictEqual(read.stdout.trim(), startOf(pid))
    })))

  it.effect("gives the start of a process whose name holds a newline, a parenthesis and a space", () =>
    Effect.scoped(
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        // Linux takes a process's name from its program's file name, so a copy of `sleep` under such a name runs as it.
        const program = `${yield* fileSystem.makeTempDirectoryScoped()}/a) b\nc`
        yield* fileSystem.copyFile("/bin/sleep", program)
        yield* fileSystem.chmod(program, 0o755)
        const child = yield* Effect.acquireRelease(
          Effect.sync(() => spawn(program, ["30"], { stdio: "ignore" })),
          (running) => Effect.sync(() => running.kill("SIGKILL"))
        )
        const pid = child.pid ?? 0
        const read = spawnSync("bash", ["-c", "source \"$0\" && start_of \"$1\"", library, String(pid)], {
          encoding: "utf8"
        })
        assert.strictEqual(read.status, 0, read.stderr)
        assert.strictEqual(read.stdout.trim(), startOf(pid))
        assert.notStrictEqual(read.stdout.trim(), "")
      }).pipe(Effect.provide(NodeServices.layer))
    ))

  it.live("sends nothing to a process whose start is not the one given, nor with none given, and fails", () =>
    Effect.scoped(Effect.gen(function*() {
      const child = yield* idleProcess()
      const pid = String(child.pid ?? 0)
      assert.strictEqual(run("signal_if_started", "TERM", pid, "0"), 1)
      assert.strictEqual(run("signal_if_started", "TERM", pid, ""), 1)
      assert.isFalse(yield* endsWithin(child, 1_000), "a process of another start was signalled")
    })))

  it.live("signals a process at its own start", () =>
    Effect.scoped(Effect.gen(function*() {
      const child = yield* idleProcess()
      const pid = child.pid ?? 0
      assert.strictEqual(run("signal_if_started", "TERM", String(pid), startOf(pid) ?? ""), 0)
      assert.isTrue(yield* endsWithin(child, 10_000))
      assert.strictEqual(child.signalCode, "SIGTERM")
    })))

  it.live("signals a group only while its leader has the start given", () =>
    Effect.scoped(Effect.gen(function*() {
      // A leader of a group of its own, as a browser the driver starts is.
      const leader = yield* idleProcess([], { detached: true })
      const pid = leader.pid ?? 0
      assert.strictEqual(run("signal_group_if_started", "KILL", String(pid), "0"), 1)
      assert.isFalse(yield* endsWithin(leader, 1_000), "a group whose leader has another start was signalled")
      assert.strictEqual(run("signal_group_if_started", "KILL", String(pid), startOf(pid) ?? ""), 0)
      assert.isTrue(yield* endsWithin(leader, 10_000))
      assert.strictEqual(leader.signalCode, "SIGKILL")
    })))
})
