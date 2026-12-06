// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createRequire, syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import * as AccessList from "../src/AccessList.ts"
import * as Storage from "../src/Storage.ts"
import { icacls } from "./Icacls.ts"

// On Windows, this user is read, and the state directory made private,
// with no program started. The case is alone in its file, since Vitest runs
// each file in a module graph of its own: `AccessList` reads this user once
// a process and keeps it, so a case before it in the same file that read
// this user would leave nothing for this one to see started.

/** The ways `node:child_process` starts a program, each of which a case below holds unused. */
const starts = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"] as const

/**
 * Runs `effect` with each of `node:child_process`'s ways of starting a
 * program replaced by one that records the program and fails, so that a
 * module that imports it, as an ES module does, finds the stand-in; and
 * gives what was started, the module put back as it was after.
 */
const recordingStarts = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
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

describe.runIf(process.platform === "win32")("this user and a private state directory on Windows", () => {
  it.effect("reads this user and makes a state directory private, starting no program", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "entry-security-"))),
      (parent) =>
        Effect.gen(function*() {
          // Two missing parts, each made private, and the first read of this user in the process before them.
          const directory = join(parent, "state", "inner")
          const { exit, started } = yield* recordingStarts(
            Effect.zip(AccessList.user, Storage.openStateDirectory(directory, { refuseShared: true }))
          )
          assert.deepStrictEqual(started, [])
          assert.strictEqual(exit._tag, "Success", String(exit))
          const identifier = exit._tag === "Success" ? exit.value[0] : ""
          // The same account as Windows' own `whoami` gives, asked once nothing is recorded.
          const listed = execFileSync(
            win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "whoami.exe"),
            [
              "/user",
              "/fo",
              "csv",
              "/nh"
            ],
            { encoding: "utf8", windowsHide: true }
          )
          assert.include(listed, `"${identifier}"`)
          yield* AccessList.requirePrivate(directory)
          writeFileSync(join(directory, "file"), "x")
          yield* AccessList.requirePrivate(directory)
          // A change of the folder's list, as a user's icacls makes, keeps the file taking its entries from the
          // folder: the list is marked as one Windows passes on.
          icacls(directory, "/grant:r", "*S-1-3-4:(OI)(CI)(RC)")
          yield* AccessList.requirePrivate(directory)
          assert.deepStrictEqual(readdirSync(parent), ["state"])
        }),
      (parent) => Effect.sync(() => rmSync(parent, { recursive: true, force: true }))
    ).pipe(Effect.provide(NodeServices.layer)))
})
