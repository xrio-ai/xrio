// SPDX-License-Identifier: AGPL-3.0-only
import { Effect } from "effect"
import { createRequire, syncBuiltinESMExports } from "node:module"

/** The ways `node:child_process` starts a program, each of which `recordingStarts` holds unused. */
const starts = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"] as const

/**
 * Runs `effect` with each of `node:child_process`'s ways of starting a
 * program replaced by one that records the program and fails, so that a
 * module that imports it, as an ES module does, finds the stand-in; and
 * gives what was started, the module put back as it was after.
 */
export const recordingStarts = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const module: Record<string, unknown> = createRequire(import.meta.url)("node:child_process")
      const real = new Map(starts.map((name) => [name, module[name]]))
      const started: Array<string> = []
      for (const name of starts) {
        module[name] = (program: string) => {
          started.push(`${name} ${program}`)
          throw new Error(`a case holds that no program is started, and ${program} was`)
        }
      }
      syncBuiltinESMExports()
      return { module, real, started }
    }),
    ({ started }) => Effect.map(Effect.exit(effect), (exit) => ({ exit, started })),
    ({ module, real }) =>
      Effect.sync(() => {
        for (const [name, start] of real) module[name] = start
        syncBuiltinESMExports()
      })
  )
