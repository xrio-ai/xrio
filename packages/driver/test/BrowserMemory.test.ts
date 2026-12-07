// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Exit, FileSystem, Schedule, Schema } from "effect"
import { spawn } from "node:child_process"
import * as BrowserMemory from "../src/BrowserMemory.ts"
import * as Connection from "../src/Connection.ts"
import { makeFakeBrowser } from "./FakeBrowser.ts"

// Fields of a process's `smaps_rollup` as Linux writes them, the Pss_ ones
// among them, whose names start as Pss's does.
const otherFields = ["Rss", "Pss_Dirty", "Pss_Anon", "Pss_File", "Pss_Shmem", "Shared_Clean", "Private_Dirty", "Swap"]

/** A field of `smaps_rollup`, its value aligned as Linux aligns it. */
const field = (name: string, value: number | string) => `${`${name}:`.padEnd(16)}${String(value).padStart(8)} kB`

/**
 * A process's `smaps_rollup`: its first line, then each field on a line of
 * its own, with `Pss` at `position` among the others.
 */
const smapsRollup = (pss: number | string, position: number) => {
  const fields = otherFields.map((name) => field(name, 7))
  fields.splice(position, 0, typeof pss === "number" ? field("Pss", pss) : `Pss:${pss}`)
  return [
    "55d5c3a50000-7ffca151d000 ---p 00000000 00:00 0                          [rollup]",
    ...fields,
    ""
  ].join("\n")
}

const Kibibytes = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 ** 32 }))
const Position = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: otherFields.length }))

describe("parseSmapsRollup", () => {
  it.effect.prop(
    "reads the proportional set size, in bytes, wherever its field is among the others",
    [Kibibytes, Position],
    ([kibibytes, position]) =>
      Effect.gen(function*() {
        assert.strictEqual(yield* BrowserMemory.parseSmapsRollup(smapsRollup(kibibytes, position)), kibibytes * 1024)
      })
  )

  // Such a process would count as taking no memory.
  it.effect("fails on a file without the field, or with a value Linux does not write", () =>
    Effect.gen(function*() {
      const malformed = [
        smapsRollup("", 1),
        smapsRollup("        12 MB", 1),
        smapsRollup("        -1 kB", 1),
        smapsRollup("       1.5 kB", 1),
        smapsRollup("          kB", 1),
        otherFields.map((name) => `${name}: 7 kB`).join("\n"),
        ""
      ]
      for (const file of malformed) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(BrowserMemory.parseSmapsRollup(file))), JSON.stringify(file))
      }
    }))
})

/**
 * A process that has exited and that its parent has not reaped, until the
 * scope closes: a shell's background child, the shell having replaced
 * itself with a program that never waits for it. The child exits only once
 * the shell runs `sleep`, since the shell would reap it if it exited earlier,
 * and stops waiting if the shell is gone; in the child, `$$` is still the
 * shell's process ID.
 */
const zombie = Effect.gen(function*() {
  const fileSystem = yield* FileSystem.FileSystem
  const script = `{ while [ -e /proc/$$ ] && [ "$(cat /proc/$$/comm)" != sleep ]; do sleep 0.01; done; } &
echo $!; exec sleep 30`
  const parent = yield* Effect.acquireRelease(
    Effect.sync(() => spawn("sh", ["-c", script], { stdio: ["ignore", "pipe", "ignore"] })),
    (child) => Effect.sync(() => child.kill("SIGKILL"))
  )
  const id = yield* Effect.callback<number>((resume) => {
    parent.stdout.once("data", (data) => resume(Effect.succeed(Number(String(data).trim()))))
  })
  // Its state, the field after its name in parentheses, is Z once it has exited.
  yield* fileSystem.readFileString(`/proc/${id}/stat`).pipe(
    Effect.filterOrFail((stat) => stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z"), () => "not exited yet"),
    Effect.retry({ schedule: Schedule.spaced("10 millis"), times: 200 })
  )
  return id
})

layer(NodeServices.layer, { excludeTestServices: true })("processes", (it) => {
  it.effect.skipIf(process.platform !== "linux")(
    "reads each listed process of the types asked for from /proc, and leaves out one that has exited",
    () =>
      Effect.gen(function*() {
        const exited = yield* zombie
        const listed = [
          { type: "browser", id: process.pid, cpuTime: 0 },
          { type: "renderer", id: process.pid, cpuTime: 0 },
          { type: "GPU", id: exited, cpuTime: 0 }
        ]
        const browser = yield* makeFakeBrowser((command) =>
          command.method === "SystemInfo.getProcessInfo" ? { result: { processInfo: listed } } : undefined
        )
        const connection = yield* Connection.make(browser.transport)
        const measured = yield* BrowserMemory.processes(
          connection,
          "5 seconds",
          (type) => type !== "renderer",
          yield* BrowserMemory.procReader()
        )
        assert.deepStrictEqual(measured.map(({ type, id }) => ({ type, id })), [{ type: "browser", id: process.pid }])
        assert.isAbove(measured[0]?.bytes ?? 0, 0)
      }).pipe(Effect.scoped)
  )
})
