// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Clock, Duration, Effect } from "effect"
import { afterEach, vi } from "vitest"
import * as EngineCommands from "../src/EngineCommands.ts"
import * as ProcessState from "../src/ProcessState.ts"
import { engineAt, noPidNamespace } from "./FoundEngines.ts"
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
  onKill: () => {},
  /** Whether the system's boot id cannot be read, as `/proc/sys/kernel/random/boot_id` for a user that may not. */
  bootUnreadable: false,
  /**
   * What the link `/proc/self/ns/pid` names, this process's process-id namespace, or the error code its read
   * fails with: the system's own unless given.
   */
  pidNamespace: undefined as string | { readonly code: string } | undefined,
  /** Run within each read of that link, as time that passes while the system answers. */
  onNamespace: () => {},
  /** What the link `/proc/self` names, the id `/proc` gives this process: the system's own unless given. */
  procSelf: undefined as string | undefined,
  /** Files whose reads give the text given here, by path, in place of the system's: none unless given. */
  files: {} as Record<string, string>,
  /**
   * What the link `/proc/self/ns/time` names, this process's time namespace, or the error code its read fails
   * with: the system's own unless given.
   */
  timeNamespace: undefined as string | { readonly code: string } | undefined
}))

/** An entry of `/proc/<pid>/stat`: a process in `state` that started at `start`, its 22nd field. */
const statLine = (state: string, start: string) => `${system.pid} (other) ${state} ${"0 ".repeat(18)}${start} 0`

// Node's `readFileSync` and `readlinkSync`, as they read every other file, but for those this file stands in: any
// path `system.files` names gives its text; `/proc/<pid>/stat` gives `system.stat` in turn, a failed read as Node's
// error with its code; the boot id fails to read when `system.bootUnreadable`; and the links `/proc/self`,
// `/proc/self/ns/pid` and `/proc/self/ns/time` give `system.procSelf`, `system.pidNamespace` and
// `system.timeNamespace` when given.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>()
  return {
    ...actual,
    readlinkSync: (...args: Parameters<typeof actual.readlinkSync>) => {
      if (args[0] === "/proc/self" && system.procSelf !== undefined) return system.procSelf
      if (args[0] === "/proc/self/ns/time" && system.timeNamespace !== undefined) {
        const answer = system.timeNamespace
        if (typeof answer !== "string") throw Object.assign(new Error(`${answer.code}: ${args[0]}`), answer)
        return answer
      }
      if (args[0] !== "/proc/self/ns/pid") return actual.readlinkSync(...args)
      system.onNamespace()
      const answer = system.pidNamespace
      if (answer === undefined) return actual.readlinkSync(...args)
      if (typeof answer !== "string") throw Object.assign(new Error(`${answer.code}: ${args[0]}`), answer)
      return answer
    },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const given = typeof args[0] === "string" ? system.files[args[0]] : undefined
      if (given !== undefined) return given
      if (args[0] === "/proc/sys/kernel/random/boot_id" && system.bootUnreadable) {
        throw Object.assign(new Error(`EACCES: ${args[0]}`), { code: "EACCES" })
      }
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
  system.bootUnreadable = false
  system.pidNamespace = undefined
  system.onNamespace = () => {}
  system.procSelf = undefined
  system.files = {}
  system.timeNamespace = undefined
})

describe("EngineCommands.endsWithin, when the system answers in between", () => {
  it.effect("does not say a process still runs that was reaped between the check that it is there and the read of /proc", () =>
    Effect.gen(function*() {
      answerKill()
      const { clock, time } = handClock()
      // There when first asked, at the 150 ms deadline of the wait, and its /proc entry gone when read, its status
      // read in that moment; then not there. Taken as not ended, it would make `notEnded` the wait's last finding.
      system.onKill = () => {
        time.millis = 150
      }
      system.exists = [true, false]
      system.stat = [{ code: "ENOENT" }]
      const ending = yield* EngineCommands.endsWithin(engineAt(system.pid), Duration.millis(150)).pipe(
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
      const ending = yield* EngineCommands.endsWithin(engineAt(system.pid), Duration.millis(150)).pipe(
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
      const ending = yield* EngineCommands.endsWithin(engineAt(system.pid), Duration.millis(150)).pipe(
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
      const ending = yield* EngineCommands.endsWithin(engineAt(system.pid), Duration.millis(150)).pipe(
        Effect.provideService(Clock.Clock, clock)
      )
      assert.strictEqual(ending, "ended")
    }))

  it.effect.skipIf(process.platform !== "linux")(
    "finds ended a process with the Engine's id that started at another time than its record gives",
    () =>
      Effect.gen(function*() {
        answerKill()
        const { clock, time } = handClock()
        const boot = yield* ProcessState.currentBoot()
        // A process has the id, and runs, at the 150 ms deadline of the wait, but started at 999 where the record
        // gives 123: another process given the id of the Engine that ended. Taken for the Engine, it would be the
        // wait's last finding, `notEnded`.
        system.onKill = () => {
          time.millis = 150
        }
        const stat = `${system.pid} (node) S ${Array.from({ length: 18 }, () => "1").join(" ")} 999 0`
        system.exists = [true, true]
        system.stat = [stat, stat]
        const ending = yield* EngineCommands.endsWithin(
          engineAt(system.pid, { started: "123", ...(boot === undefined ? {} : { boot }) }),
          Duration.millis(150)
        ).pipe(Effect.provideService(Clock.Clock, clock))
        assert.strictEqual(ending, "ended")
      })
  )

  it.effect.skipIf(process.platform !== "linux")(
    "finds ended a process whose start differs from its record's, though the boot cannot be read",
    () =>
      Effect.gen(function*() {
        answerKill()
        const { clock, time } = handClock()
        const boot = yield* ProcessState.currentBoot()
        // The start is read and differs, 999 where the record gives 123; the boot cannot be read. One mismatch read
        // is another process.
        system.bootUnreadable = true
        system.onKill = () => {
          time.millis = 150
        }
        const stat = `${system.pid} (node) S ${Array.from({ length: 18 }, () => "1").join(" ")} 999 0`
        system.exists = [true, true]
        system.stat = [stat, stat]
        const ending = yield* EngineCommands.endsWithin(
          engineAt(system.pid, { started: "123", boot: boot ?? "a-boot" }),
          Duration.millis(150)
        ).pipe(Effect.provideService(Clock.Clock, clock))
        assert.strictEqual(ending, "ended")
      })
  )

  it.effect.skipIf(process.platform !== "linux")(
    "finds ended a process whose start differs from a record that gives its start and no boot",
    () =>
      Effect.gen(function*() {
        answerKill()
        const { clock, time } = handClock()
        // A record written by an Engine that could read its start and not the boot: the start it gives still tells
        // a process given its id, started at 999 where the record gives 123.
        system.onKill = () => {
          time.millis = 150
        }
        const stat = `${system.pid} (node) S ${Array.from({ length: 18 }, () => "1").join(" ")} 999 0`
        system.exists = [true, true]
        system.stat = [stat, stat]
        const ending = yield* EngineCommands.endsWithin(engineAt(system.pid, { started: "123" }), Duration.millis(150))
          .pipe(Effect.provideService(Clock.Clock, clock))
        assert.strictEqual(ending, "ended")
      })
  )

  it.effect.skipIf(process.platform !== "linux")(
    "does not take a process whose start cannot be read for the Engine ended, so that its exit is not confirmed",
    () =>
      Effect.gen(function*() {
        answerKill()
        const { clock, time } = handClock()
        const boot = yield* ProcessState.currentBoot()
        // A process has the id at the deadline, and its /proc entry cannot be read, as one its user may not read:
        // its start is not known, which is no mismatch.
        system.onKill = () => {
          time.millis = 150
        }
        system.exists = [true, true]
        system.stat = [{ code: "EACCES" }, { code: "EACCES" }]
        const ending = yield* EngineCommands.endsWithin(
          engineAt(system.pid, { started: "123", ...(boot === undefined ? {} : { boot }) }),
          Duration.millis(150)
        ).pipe(Effect.provideService(Clock.Clock, clock))
        assert.strictEqual(ending, "notEnded")
      })
  )

  it.effect.skipIf(process.platform !== "linux")(
    "does not take a process for the Engine ended when its record and this process are in two process-id namespaces",
    () =>
      Effect.gen(function*() {
        const kill = answerKill()
        const { clock, time } = handClock()
        const boot = yield* ProcessState.currentBoot()
        // No process has the record's id here, as for an Engine in a container of its own whose ids mean other
        // processes in this one: its record names another namespace than this process's.
        system.pidNamespace = "pid:[4026531836]"
        system.onNamespace = () => {
          time.millis = 150
        }
        system.exists = [false, false]
        const ending = yield* EngineCommands.endsWithin(
          engineAt(system.pid, {
            started: "123",
            pidNamespace: "pid:[4026532999]",
            ...(boot === undefined ? {} : { boot })
          }),
          Duration.millis(150)
        ).pipe(Effect.provideService(Clock.Clock, clock))
        assert.strictEqual(ending, "notEnded")
        // Nothing was asked of the id, which names no process this one can see.
        assert.isFalse(kill.mock.calls.some(([target]) => target === system.pid))
        // In the record's own namespace, the same record's process is found ended once none has its id.
        system.pidNamespace = "pid:[4026532999]"
        time.millis = 0
        const same = yield* EngineCommands.endsWithin(
          engineAt(system.pid, {
            started: "123",
            pidNamespace: "pid:[4026532999]",
            ...(boot === undefined ? {} : { boot })
          }),
          Duration.millis(150)
        ).pipe(Effect.provideService(Clock.Clock, clock))
        assert.strictEqual(same, "ended")
      })
  )

  it.effect.skipIf(process.platform !== "linux")(
    "does not take a process for the Engine ended when its record names no namespace, or this one cannot be read",
    () =>
      Effect.gen(function*() {
        answerKill()
        const { clock, time } = handClock()
        system.onNamespace = () => {
          time.millis = 150
        }
        // A record written before records named their namespace, its process gone.
        system.exists = [false, false]
        const unnamed = yield* EngineCommands.endsWithin(
          engineAt(system.pid, { started: "123", pidNamespace: noPidNamespace }),
          Duration.millis(150)
        ).pipe(Effect.provideService(Clock.Clock, clock))
        assert.strictEqual(unnamed, "notEnded")
        // This process's own namespace unreadable, as for a user that may not read the link.
        system.pidNamespace = { code: "EACCES" }
        time.millis = 0
        const unreadable = yield* EngineCommands.endsWithin(
          engineAt(system.pid, { started: "123", pidNamespace: "pid:[4026532999]" }),
          Duration.millis(150)
        ).pipe(Effect.provideService(Clock.Clock, clock))
        assert.strictEqual(unreadable, "notEnded")
      })
  )
})

describe("ProcessState.sameProcess, with a /proc of another namespace", () => {
  it.effect.skipIf(process.platform !== "linux")(
    "takes nothing /proc gives of a process for the record's when /proc numbers its entries in another namespace",
    () =>
      Effect.gen(function*() {
        answerKill()
        const boot = yield* ProcessState.currentBoot()
        // The record's namespace is this process's own, and a process has the id; but /proc was mounted for
        // another namespace, as an ancestor's within a container, so that its `self` names another id, its NStgid
        // gives two, and its entry for the id is another process's: here one that has exited, and then one started
        // at another time.
        system.procSelf = String(process.pid + 1)
        system.files = { "/proc/self/status": `Name:\tnode\nNStgid:\t${process.pid + 1}\t${process.pid}\n` }
        system.exists = [true, true]
        // Its entry read for its state, then for its start: an exited one, then a running one started at 999.
        system.stat = [statLine("Z", "123"), statLine("S", "999"), statLine("S", "999")]
        const record = engineAt(system.pid, { started: "123", ...(boot === undefined ? {} : { boot }) })
        assert.strictEqual(yield* ProcessState.sameProcess(system.pid, record), "unknown")
        assert.strictEqual(yield* ProcessState.sameProcess(system.pid, record), "unknown")
        // With /proc this namespace's, the same entries read as an ended process and then another one.
        system.procSelf = String(process.pid)
        system.files = { "/proc/self/status": `Name:\tnode\nNStgid:\t${process.pid}\n` }
        assert.strictEqual(yield* ProcessState.sameProcess(system.pid, record), "ended")
        assert.strictEqual(yield* ProcessState.sameProcess(system.pid, record), "other")
      })
  )

  it.effect.skipIf(process.platform !== "linux")(
    "takes nothing /proc gives when this process has the same id in an ancestor's namespace as in its own",
    () =>
      Effect.gen(function*() {
        answerKill()
        const boot = yield* ProcessState.currentBoot()
        const record = engineAt(system.pid, { started: "123", ...(boot === undefined ? {} : { boot }) })
        // A /proc mounted for an ancestor's namespace whose `self` happens to name this process's own id: its
        // NStgid gives one id for each namespace from the mount's down, so two.
        system.procSelf = String(process.pid)
        system.files = { "/proc/self/status": `Name:\tnode\nNStgid:\t${process.pid}\t${process.pid}\n` }
        system.exists = [true]
        system.stat = [statLine("Z", "123")]
        assert.strictEqual(yield* ProcessState.sameProcess(system.pid, record), "unknown")
        // This namespace's own /proc gives one, the same exited entry is then read as the process ended.
        system.files = { "/proc/self/status": `Name:\tnode\nNStgid:\t${process.pid}\n` }
        assert.strictEqual(yield* ProcessState.sameProcess(system.pid, record), "ended")
      })
  )

  it.effect.skipIf(process.platform !== "linux")(
    "takes /proc/self naming this process's id for /proc's own, where the kernel gives no NStgid line",
    () =>
      Effect.gen(function*() {
        answerKill()
        const record = engineAt(system.pid, { started: "123" })
        // A kernel before Linux 4.1 writes no NStgid line: `/proc/self` decides, a stated limit.
        system.files = { "/proc/self/status": "Name:\tnode\nPid:\t1\n" }
        system.procSelf = String(process.pid + 1)
        system.exists = [false]
        assert.strictEqual(yield* ProcessState.sameProcess(system.pid, record), "unknown")
        system.procSelf = String(process.pid)
        assert.strictEqual(yield* ProcessState.sameProcess(system.pid, record), "ended")
      })
  )
})

/** An entry of `/proc/<pid>/stat` of a running process that started at `start`. */
const startedAt = (start: string) => statLine("S", start)

describe("ProcessState.ownIdentity", () => {
  it.effect.skipIf(process.platform !== "linux")(
    "gives the start xrio serve records from /proc/self, not from /proc under its id, which an ancestor's gives another",
    () =>
      Effect.gen(function*() {
        // Behind a /proc mounted for an ancestor's namespace, the entry under this process's own id is another's.
        system.files = { "/proc/self/stat": startedAt("555"), [`/proc/${process.pid}/stat`]: startedAt("999") }
        system.timeNamespace = "time:[4026531834]"
        const identity = yield* ProcessState.ownIdentity()
        assert.strictEqual(identity.started, "555")
        assert.strictEqual(identity.timeNamespace, "time:[4026531834]")
        assert.strictEqual(identity.pidNamespace, yield* ProcessState.currentPidNamespace())
        assert.strictEqual(identity.boot, yield* ProcessState.currentBoot())
      })
  )
})

describe("ProcessState.identityOf", () => {
  it("carries every field of a record that tells its process apart, and nothing else", () => {
    const identity = {
      started: "123",
      boot: "boot-id",
      pidNamespace: "pid:[4026531836]",
      timeNamespace: "time:[4026531834]"
    }
    // As the finder copies a record's identity into the Engine it found: a field left behind would fail here.
    assert.deepStrictEqual(
      ProcessState.identityOf({ ...identity, pid: 4242, url: "http://127.0.0.1:1" } as ProcessState.ProcessIdentity),
      identity
    )
    assert.deepStrictEqual(Object.keys(ProcessState.identityOf({})).toSorted(), Object.keys(identity).toSorted())
  })
})

describe("ProcessState.sameProcess, across time namespaces", () => {
  it.effect.skipIf(process.platform !== "linux")(
    "compares no start read in another time namespace than the record's, which the kernel gives shifted",
    () =>
      Effect.gen(function*() {
        answerKill()
        const boot = yield* ProcessState.currentBoot()
        // The record's process runs, in this process-id namespace and this /proc, but in another time namespace:
        // the kernel gives this reader its start with this namespace's boottime offset, another count.
        const record = engineAt(system.pid, {
          started: "123",
          timeNamespace: "time:[4026532111]",
          ...(boot === undefined ? {} : { boot })
        })
        system.timeNamespace = "time:[4026531834]"
        system.exists = [true, true]
        system.stat = [startedAt("8640123"), startedAt("8640123"), startedAt("8640123")]
        assert.strictEqual(yield* ProcessState.sameProcess(system.pid, record), "unknown")
        // Read in the record's own time namespace, the same start differs, and the process is another's.
        system.timeNamespace = "time:[4026532111]"
        assert.strictEqual(yield* ProcessState.sameProcess(system.pid, record), "other")
      })
  )

  it.effect.skipIf(process.platform !== "linux")(
    "compares no start when neither side could read its time namespace, and does where the kernel has none",
    () =>
      Effect.gen(function*() {
        answerKill()
        const boot = yield* ProcessState.currentBoot()
        // The Engine could not read its time link: the record it writes (`ownIdentity`) names no time namespace,
        // not `none`; and nor can this process read its own, so the two are not known to be one, and the
        // shifted start is not compared.
        system.timeNamespace = { code: "EACCES" }
        const written = yield* ProcessState.ownIdentity()
        assert.notProperty(written, "timeNamespace")
        const withoutTime = { ...written, started: "123", ...(boot === undefined ? {} : { boot }) }
        system.exists = [true, true]
        system.stat = [startedAt("8640123"), startedAt("8640123"), startedAt("8640123")]
        assert.strictEqual(yield* ProcessState.sameProcess(system.pid, withoutTime), "unknown")
        // A kernel with no time namespaces has no such link: the record says `none`, this process finds the same,
        // and the start, one count there, differs.
        system.timeNamespace = { code: "ENOENT" }
        const none = { ...(yield* ProcessState.ownIdentity()), started: "123", ...(boot === undefined ? {} : { boot }) }
        assert.strictEqual(none.timeNamespace, ProcessState.noTimeNamespaces)
        assert.strictEqual(yield* ProcessState.sameProcess(system.pid, none), "other")
      })
  )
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
