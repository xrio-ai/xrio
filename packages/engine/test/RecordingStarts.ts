// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { createRequire, syncBuiltinESMExports } from "node:module"

/** The ways `node:child_process` starts a program, each of which `holdingStartsTo` holds. */
const starts = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"] as const

/** What `holdingStartsTo` gives: each start it refused so far, and `release`, which puts `node:child_process` back. */
export interface StartsHeld {
  readonly refused: ReadonlyArray<string>
  readonly release: () => void
}

/**
 * Holds every way `node:child_process` starts a program, until `release`, to
 * the programs `allowed` names, each by the path it is started by, in any
 * letter case: any other start is recorded and refused, failing where it is
 * made, and an allowed one starts as it would. A module that imports
 * `node:child_process`, as an ES module does, finds the stand-ins.
 */
export const holdingStartsTo = (allowed: ReadonlyArray<string>): StartsHeld => {
  const module: Record<string, unknown> = createRequire(import.meta.url)("node:child_process")
  const real = new Map(starts.map((name) => [name, module[name]]))
  const names = new Set(allowed.map((program) => program.toLowerCase()))
  const refused: Array<string> = []
  for (const name of starts) {
    const start = real.get(name)
    module[name] = (program: string, ...rest: Array<unknown>) => {
      if (typeof start === "function" && names.has(program.toLowerCase())) {
        return Reflect.apply(start, module, [program, ...rest])
      }
      refused.push(`${name} ${program}`)
      throw new Error(`a case holds which programs it starts, and ${program} is not one of them`)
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
