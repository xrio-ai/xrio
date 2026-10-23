// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import * as Seccomp from "../src/Seccomp.ts"

/**
 * A thread's `/proc` status file as Linux writes it, with its seccomp fields
 * among the others, each left out when undefined, as a kernel without them
 * does.
 */
const status = (name: string, mode?: number | string, filterCount?: number | string) =>
  [
    `Name:\t${name}`,
    "Umask:\t0022",
    "State:\tS (sleeping)",
    "Tgid:\t4242",
    "Pid:\t4243",
    "NoNewPrivs:\t1",
    ...(mode === undefined ? [] : [`Seccomp:\t${mode}`]),
    ...(filterCount === undefined ? [] : [`Seccomp_filters:\t${filterCount}`]),
    "Speculation_Store_Bypass:\tthread vulnerable",
    "Cpus_allowed_list:\t0-95",
    ""
  ].join("\n")

// Linux escapes a line break in a thread's name, so a name holds any character but `\n`.
const Name = Schema.String.check(Schema.isMaxLength(15), Schema.isPattern(/^[^\n]*$/))
const Mode = Schema.UndefinedOr(Schema.Literals([0, 1, 2]))
const FilterCount = Schema.UndefinedOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 })))

const thread = (mode: number | undefined, filterCount?: number): Seccomp.ThreadSeccomp => ({
  name: "thread",
  mode,
  filterCount
})

describe("parseStatus", () => {
  it.effect.prop(
    "reads the name, mode and count of filters, and leaves out those the kernel leaves out",
    [Name, Mode, FilterCount],
    ([name, mode, filterCount]) =>
      Effect.gen(function*() {
        assert.deepStrictEqual(yield* Seccomp.parseStatus(status(name, mode, filterCount)), { name, mode, filterCount })
      })
  )

  it.effect("reads an empty name, and one holding what ends a line in a regular expression", () =>
    Effect.gen(function*() {
      for (const name of ["", "a\rb", "a\u2028b\u2029c"]) {
        assert.deepStrictEqual(yield* Seccomp.parseStatus(status(name, 2, 3)), { name, mode: 2, filterCount: 3 })
      }
    }))

  // A thread judged by such a value would be counted outside its filter.
  it.effect("fails on a mode or count of filters that Linux does not write", () =>
    Effect.gen(function*() {
      const malformed = [
        status("thread", 2, "invalid"),
        status("thread", 2, ""),
        status("thread", 2, "-1"),
        status("thread", 2, "1.5"),
        status("thread", 2, " 1"),
        status("thread", 3, 1),
        status("thread", "x", 1)
      ]
      for (const file of malformed) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(Seccomp.parseStatus(file))), JSON.stringify(file))
      }
    }))
})

describe("filtered", () => {
  it.prop(
    "counts a thread filtered when it carries more filters than the browser process",
    [FilterCount, FilterCount],
    ([browserCount, threadCount]) => {
      if (browserCount === undefined || threadCount === undefined) return
      assert.strictEqual(
        Seccomp.filtered(thread(2, browserCount), thread(2, threadCount)),
        threadCount > browserCount
      )
    }
  )

  it("tells by the mode alone, before Linux 5.9, only where the browser process runs under no filter", () => {
    assert.isTrue(Seccomp.filtered(thread(0), thread(2)))
    assert.isFalse(Seccomp.filtered(thread(0), thread(0)))
    // Inside a container whose own filter every process carries.
    assert.isUndefined(Seccomp.filtered(thread(2), thread(2)))
  })

  it("counts no thread filtered on a kernel without seccomp", () => {
    assert.isFalse(Seccomp.filtered(thread(undefined), thread(undefined)))
  })
})
