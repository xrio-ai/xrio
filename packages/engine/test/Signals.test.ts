// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { endsWithin, idleProcess } from "@xrio-dev/driver/test/Processes"
import { Effect } from "effect"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { signalDescendant } from "./Signals.ts"

/**
 * A child of the test's that starts an idle child of its own, a grandchild
 * of the test's, and gives the grandchild's ID once it has written it. The
 * child ends the grandchild, then itself, on SIGTERM, which it is sent when
 * the scope closes: the release is in place from the spawn on, so that a
 * child that never names the grandchild is ended too. A child that ends,
 * fails to start, or writes anything but an ID first fails the case, with
 * what happened.
 */
const withGrandchild = Effect.gen(function*() {
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      spawn(process.execPath, [
        "-e",
        [
          // Its handler first, so that a SIGTERM that comes as it starts the grandchild still ends both.
          "let grandchild",
          "process.on(\"SIGTERM\", () => { grandchild?.kill(\"SIGKILL\"); process.exit(0) })",
          "grandchild = require(\"node:child_process\").spawn(process.execPath, [\"-e\", \"setInterval(() => {}, 1000)\"], { stdio: \"ignore\" })",
          "console.log(grandchild.pid)",
          "setInterval(() => {}, 1000)"
        ].join("\n")
      ], { stdio: ["ignore", "pipe", "inherit"] })
    ),
    (spawned) => Effect.sync(() => spawned.kill("SIGTERM"))
  )
  const line = yield* Effect.callback<string>((resume) => {
    createInterface({ input: child.stdout }).once("line", (text) => resume(Effect.succeed(text)))
    child.once(
      "exit",
      (code, signal) => resume(Effect.die(`the child ended with ${code ?? signal} before naming its own`))
    )
    child.once("error", (cause) => resume(Effect.die(cause)))
  })
  if (!/^\d+$/u.test(line)) return yield* Effect.die(`the child wrote ${JSON.stringify(line)}, not its own child's ID`)
  return { child, grandchild: Number(line) }
})

describe("signalDescendant", () => {
  it.live("sends nothing to a process whose parent is not the one named, and says so", () =>
    Effect.gen(function*() {
      const child = yield* idleProcess()
      const pid = child.pid ?? 0
      // Its parent is this process, not itself.
      assert.isFalse(signalDescendant(pid, { ancestor: pid }, "SIGTERM"))
      assert.isFalse(yield* endsWithin(child, 1_000), "a process of another parent was signalled")
    }).pipe(Effect.scoped))

  it.live("signals a process whose parent is the one named", () =>
    Effect.gen(function*() {
      const child = yield* idleProcess()
      assert.isTrue(signalDescendant(child.pid ?? 0, { ancestor: process.pid }, "SIGTERM"))
      assert.isTrue(yield* endsWithin(child, 10_000))
      assert.strictEqual(child.signalCode, "SIGTERM")
    }).pipe(Effect.scoped))

  // With signal 0, which sends nothing: the grandchild's parent, not this process, would collect it once it ended, so
  // a real signal to its ID after the walk could reach a process given that ID since.
  it.live("passes a grandchild only when it may be two steps below the process named", () =>
    Effect.gen(function*() {
      const { grandchild } = yield* withGrandchild
      assert.isFalse(signalDescendant(grandchild, { ancestor: process.pid }, 0))
      assert.isTrue(signalDescendant(grandchild, { ancestor: process.pid, generations: 2 }, 0))
    }).pipe(Effect.scoped))

  // On Linux, where a process's start is read.
  it.live.skipIf(process.platform !== "linux")(
    "sends nothing to a child whose start is not the one given",
    () =>
      Effect.gen(function*() {
        const child = yield* idleProcess()
        assert.isFalse(signalDescendant(child.pid ?? 0, { ancestor: process.pid, started: "0" }, "SIGTERM"))
        assert.isFalse(yield* endsWithin(child, 1_000), "a process of another start was signalled")
      }).pipe(Effect.scoped)
  )
})
