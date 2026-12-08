// SPDX-License-Identifier: AGPL-3.0-only
// How the patched process spawner stops a browser on Windows where it cannot
// read the system folder: a file of its own, so that no stop before it in this
// process has read the folder, which the spawner keeps once read.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@xrio-dev/driver"
import { systemPath } from "@xrio-dev/engine/test/Paths"
import { Effect, FileSystem } from "effect"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { win32 } from "node:path"
import { withVariable } from "./ProcessVariable.ts"
import { windowsProgram } from "./ServedBuilds.ts"

/** Runs `effect` in a process where `node:ffi` cannot be loaded, as on a Node that has none. */
const withoutFfi = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      // Put back as it was, the very function, once `effect` has run.
      const own = Object.getOwnPropertyDescriptor(process, "getBuiltinModule")
      const load = process.getBuiltinModule.bind(process)
      const withoutIt: typeof process.getBuiltinModule = (id: string) => id === "node:ffi" ? undefined : load(id)
      process.getBuiltinModule = withoutIt
      return own
    }),
    () => effect,
    (own) =>
      Effect.sync(() => {
        if (own === undefined) Reflect.deleteProperty(process, "getBuiltinModule")
        else Object.defineProperty(process, "getBuiltinModule", own)
      })
  )

/** Whether the process numbered `pid` still runs. */
const running = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe.runIf(process.platform === "win32")("a browser's stop on Windows without the system folder", () => {
  // On the live clock, as the browser's start is waited for on it; long, as the stand-ins are copies of Node.
  it.live(
    "stops a browser that never answers by Node's own kill, never by a taskkill PATH finds",
    () =>
      Effect.gen(function*() {
        const fileSystem = yield* FileSystem.FileSystem
        const parent = yield* systemPath(yield* fileSystem.makeTempDirectoryScoped())
        const decoys = win32.join(parent, "path")
        mkdirSync(decoys)
        const marker = win32.join(decoys, "started")
        yield* windowsProgram(
          win32.join(decoys, "taskkill.exe"),
          `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")\nprocess.exit(1)\n`
        )
        // A program that records its process id, then never answers.
        const pidFile = win32.join(parent, "pid")
        const silent = win32.join(parent, "silent.exe")
        yield* windowsProgram(
          silent,
          `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))\n`
            + "setInterval(() => {}, 1_000)\n"
        )
        const error = yield* withVariable(
          "PATH",
          `${decoys};${process.env["PATH"] ?? ""}`,
          withoutFfi(Effect.flip(Effect.scoped(Browser.launch({
            executablePath: silent,
            headless: true,
            screen: { width: 1920, height: 1080 },
            webRtcPolicy: "disable_non_proxied_udp",
            environment: Browser.environmentFrom(process.env),
            startTimeout: "2 seconds"
          }))))
        )
        assert.include(error.message, "did not answer after starting")
        assert.isFalse(running(Number(readFileSync(pidFile, "utf8"))), "the browser still runs")
        assert.isFalse(existsSync(marker), "the taskkill.exe PATH finds first was started")
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 120_000 }
  )
})
