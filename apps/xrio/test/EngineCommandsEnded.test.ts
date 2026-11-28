// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Duration, Effect } from "effect"
import { afterEach, vi } from "vitest"
import * as EngineCommands from "../src/EngineCommands.ts"
import * as ProcessState from "../src/ProcessState.ts"
import { handClock } from "./LateClock.ts"

/** What the system says of `system.pid`, as this file makes it say, one answer for each call in turn. */
const system = vi.hoisted(() => ({
  /** A process id no process of the test's has: what the system says of it is the test's own. */
  pid: 2_147_000_001,
  /** For each `process.kill(pid, 0)`, in turn: whether a process has that id. */
  exists: [] as Array<boolean>,
  /** For each read of `/proc/<pid>/stat`, in turn: its text, or the error code its read fails with. */
  stat: [] as Array<string | { readonly code: string }>,
  /** Run within each `process.kill(pid, 0)`, as time that passes while the system answers. */
  onKill: () => {}
}))

// Node's `readFileSync`, as it reads every other file, but for `/proc/<pid>/stat`, whose reads give
// `system.stat` in turn, a failed read as Node's error with its code.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>()
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      if (args[0] !== `/proc/${system.pid}/stat`) return actual.readFileSync(...args)
      const answer = system.stat.shift() ?? { code: "ENOENT" }
      if (typeof answer !== "string") throw Object.assign(new Error(`${answer.code}: ${args[0]}`), answer)
      return answer
    }
  }
})

/** Makes `process.kill(pid, 0)` answer from `system.exists`, a process that is not there as Node's `ESRCH`. */
const answerKill = () => {
  const actual = process.kill.bind(process)
  return vi.spyOn(process, "kill").mockImplementation((target, signal) => {
    if (target !== system.pid) return actual(target, signal)
    system.onKill()
    if (system.exists.shift() === true) return true
    throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" })
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  system.exists = []
  system.stat = []
  system.onKill = () => {}
})

describe("EngineCommands.endsWithin, when the system answers in between", () => {
  it.effect("does not say a process still runs that was reaped between the check that it is there and the read of /proc", () =>
    Effect.gen(function*() {
      answerKill()
      const { clock, time } = handClock()
      // There when first asked, at the 150 ms deadline of the wait, and its /proc entry gone when read, its status
      // read in that moment; then not there. Taken for running, it would be the wait's last finding.
      system.onKill = () => {
        time.millis = 150
      }
      system.exists = [true, false]
      system.stat = [{ code: "ENOENT" }]
      const ending = yield* EngineCommands.endsWithin(system.pid, Duration.millis(150)).pipe(
        Effect.provideService(Clock.Clock, clock)
      )
      assert.strictEqual(ending, "ended")
    }))

  it.effect("finds ended only late a process the check found ended once that check had crossed the deadline", () =>
    Effect.gen(function*() {
      answerKill()
      const { clock, time } = handClock()
      // The check begins in time, at 0 ms of a 150 ms wait, and the system answers that no process has the id
      // only at 200 ms.
      system.onKill = () => {
        time.millis = 200
      }
      system.exists = [false]
      const ending = yield* EngineCommands.endsWithin(system.pid, Duration.millis(150)).pipe(
        Effect.provideService(Clock.Clock, clock)
      )
      assert.strictEqual(ending, "endedLate")
    }))

  it.effect("does not say a process still runs whose /proc read fails with ESRCH, once reaped after its open", () =>
    Effect.gen(function*() {
      answerKill()
      const { clock, time } = handClock()
      system.onKill = () => {
        time.millis = 150
      }
      system.exists = [true, false]
      system.stat = [{ code: "ESRCH" }]
      const ending = yield* EngineCommands.endsWithin(system.pid, Duration.millis(150)).pipe(
        Effect.provideService(Clock.Clock, clock)
      )
      assert.strictEqual(ending, "ended")
    }))

  it.effect("finds ended a process its parent is reaping, in state X", () =>
    Effect.gen(function*() {
      answerKill()
      const { clock, time } = handClock()
      system.onKill = () => {
        time.millis = 150
      }
      system.exists = [true]
      system.stat = [`${system.pid} (node) X 1 1 1 0 -1`]
      const ending = yield* EngineCommands.endsWithin(system.pid, Duration.millis(150)).pipe(
        Effect.provideService(Clock.Clock, clock)
      )
      assert.strictEqual(ending, "ended")
    }))

  it.effect("gives gone for a process no longer there at its signal, sent for one there, and SignalRefused otherwise", () =>
    Effect.gen(function*() {
      answerKill()
      system.exists = [false, true]
      assert.strictEqual(yield* EngineCommands.signalStop(system.pid), "gone")
      assert.strictEqual(yield* EngineCommands.signalStop(system.pid), "sent")
      // A process of another user's, which this one may not signal.
      vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" })
      })
      const refused = yield* Effect.flip(EngineCommands.signalStop(system.pid))
      assert.strictEqual(refused._tag, "SignalRefused")
      assert.include(refused.reason, "EPERM")
    }))
})

describe("ProcessState.startOf", () => {
  it.effect("gives the 22nd field of /proc/<pid>/stat, its start, past a name that holds ') ' and spaces", () =>
    Effect.gen(function*() {
      // The name, in parentheses, may hold anything; the fields after it are the state, then the 4th to the 52nd.
      const after = Array.from({ length: 49 }, (_, index) => index + 4 === 22 ? "987654321" : String(index + 4))
      system.stat = [`${system.pid} (a ) b (c) d) S ${after.join(" ")}`]
      assert.strictEqual(yield* ProcessState.startOf(system.pid), "987654321")
      // One whose entry cannot be read gives none.
      system.stat = [{ code: "ENOENT" }]
      assert.isUndefined(yield* ProcessState.startOf(system.pid))
    }))
})
