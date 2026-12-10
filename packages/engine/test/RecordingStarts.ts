// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, assert, beforeEach } from "@effect/vitest"
import { Effect } from "effect"
import { createRequire, syncBuiltinESMExports } from "node:module"
import { fileURLToPath } from "node:url"
import { icaclsPath } from "./Icacls.ts"

/** The ways `node:child_process` starts a program, each of which `holdingStartsTo` holds. */
const starts = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"] as const

/** The ways that run their command through a shell whatever their options say. */
const throughShell: ReadonlySet<string> = new Set(["exec", "execSync"])

/** What `holdingStartsTo` gives: each start it refused so far, and `release`, which puts `node:child_process` back. */
export interface StartsHeld {
  readonly refused: ReadonlyArray<string>
  readonly release: () => void
}

/** The program a start names, a URL read as its path, as `fork` and `spawn` take one. */
const programOf = (program: unknown) => (program instanceof URL ? fileURLToPath(program) : String(program))

/** Whether a start's options, the one object after its program that is not its arguments, ask for a shell. */
const asksForShell = (rest: ReadonlyArray<unknown>) =>
  rest.some((argument) =>
    typeof argument === "object" && argument !== null && !Array.isArray(argument)
    && Boolean(Reflect.get(argument, "shell"))
  )

/**
 * Holds every way `node:child_process` starts a program, until `release`, to
 * the programs `allowed` names, each by the path it is started by, in any
 * letter case: any other start is recorded and refused, failing where it is
 * made, and an allowed one starts as it would. A start through a shell, as
 * `exec` makes and as the option `shell` asks for, is refused whatever it
 * names, since the shell, not the program, is what starts. A module that
 * imports `node:child_process`, as an ES module does, finds the stand-ins.
 */
export const holdingStartsTo = (allowed: ReadonlyArray<string>): StartsHeld => {
  const module: Record<string, unknown> = createRequire(import.meta.url)("node:child_process")
  const real = new Map(starts.map((name) => [name, module[name]]))
  const names = new Set(allowed.map((program) => program.toLowerCase()))
  const refused: Array<string> = []
  for (const name of starts) {
    const start = real.get(name)
    module[name] = (program: unknown, ...rest: Array<unknown>) => {
      const path = programOf(program)
      const shell = throughShell.has(name) || asksForShell(rest)
      if (typeof start === "function" && !shell && names.has(path.toLowerCase())) {
        return Reflect.apply(start, module, [program, ...rest])
      }
      refused.push(shell ? `${name} ${path}, through a shell` : `${name} ${path}`)
      throw new Error(`a case holds which programs it starts, and ${path}${shell ? " through a shell" : ""} is not one`)
    }
  }
  syncBuiltinESMExports()
  return {
    refused,
    release: () => {
      for (const [name, start] of real) module[name] = start
      syncBuiltinESMExports()
    }
  }
}

/**
 * Runs `effect` with each of `node:child_process`'s ways of starting a
 * program refused and recorded (`holdingStartsTo`, with nothing allowed),
 * and gives its exit with what was started, the module put back as it was
 * after.
 */
export const recordingStarts = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => holdingStartsTo([])),
    (held) => Effect.map(Effect.exit(effect), (exit) => ({ exit, started: held.refused })),
    (held) => Effect.sync(() => held.release())
  )

/**
 * Holds each case of the suite it is called in to `icacls` and Node, the
 * only programs the Engine's Windows suites start (`holdingStartsTo`), and
 * fails a case after it if it started another: those start in milliseconds,
 * where a first start of Windows PowerShell took seconds on a hosted runner,
 * and a case that made one ran past its time limit.
 */
export const startingOnlyIcaclsAndNode = () => {
  let held: StartsHeld | undefined
  beforeEach(() => {
    held = holdingStartsTo([icaclsPath, process.execPath])
  })
  afterEach(() => {
    held?.release()
    assert.deepStrictEqual(held?.refused, [])
  })
}
