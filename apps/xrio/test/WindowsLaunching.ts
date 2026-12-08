// SPDX-License-Identifier: AGPL-3.0-only
// What the cases of a browser's start and stop on Windows share: the launch
// `xrio` makes, a decoy taskkill.exe, a browser that never answers and
// starts a child, and stand-ins for node:ffi as the patched process spawner
// loads it to read the system folder.
import { Browser } from "@xrio-dev/driver"
import { Duration, Effect } from "effect"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { win32 } from "node:path"
import { windowsProgram } from "./ServedBuilds.ts"

/** A headless launch of the browser at `executablePath`, as `xrio` makes one, within `startTimeout` to answer. */
export const launchOptions = (executablePath: string, startTimeout: Duration.Input): Browser.LaunchOptions => ({
  executablePath,
  headless: true,
  screen: { width: 1920, height: 1080 },
  webRtcPolicy: "disable_non_proxied_udp",
  environment: Browser.environmentFrom(process.env),
  startTimeout
})

/**
 * A `taskkill.exe` in `folder`, made there, which records its start and
 * stops nothing. Gives whether it was started, read when asked.
 */
export const decoyTaskkill = Effect.fn("WindowsLaunching.decoyTaskkill")(function*(folder: string) {
  mkdirSync(folder, { recursive: true })
  const marker = win32.join(folder, "started")
  yield* windowsProgram(
    win32.join(folder, "taskkill.exe"),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")\nprocess.exit(1)\n`
  )
  return () => existsSync(marker)
})

/**
 * A browser in `folder` that never answers, and starts a child that never
 * ends either, as a browser starts its own processes. Gives its path, and
 * the two process ids, the browser's and its child's, read once it has
 * started them.
 */
export const silentWithChild = Effect.fn("WindowsLaunching.silentWithChild")(function*(folder: string) {
  const child = win32.join(folder, "child.exe")
  yield* windowsProgram(child, "setInterval(() => {}, 1_000)\n")
  const ids = win32.join(folder, "ids")
  const browser = win32.join(folder, "silent.exe")
  yield* windowsProgram(
    browser,
    `const started = require("node:child_process").spawn(${JSON.stringify(child)}, { stdio: "ignore" })\n`
      + `started.on("spawn", () => require("node:fs").writeFileSync(${
        JSON.stringify(ids)
      }, \`\${process.pid} \${started.pid}\`))\n`
      + "setInterval(() => {}, 1_000)\n"
  )
  const started = () => {
    const [browserId = "", childId = ""] = readFileSync(ids, "utf8").split(" ")
    return { browser: Number(browserId), child: Number(childId) }
  }
  return { browser, started }
})

/** Whether the process numbered `pid` still runs. */
export const running = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Runs `effect` with `node:ffi`, as `process.getBuiltinModule` gives it,
 * replaced by `ffi`: `undefined` for a Node that has none.
 */
export const withFfi = <A, E, R>(ffi: object | undefined, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      // Put back as it was, the very function, once `effect` has run.
      const own = Object.getOwnPropertyDescriptor(process, "getBuiltinModule")
      const load = process.getBuiltinModule.bind(process)
      const replaced: typeof process.getBuiltinModule = (id: string) => id === "node:ffi" ? ffi : load(id)
      process.getBuiltinModule = replaced
      return own
    }),
    () => effect,
    (own) =>
      Effect.sync(() => {
        if (own === undefined) Reflect.deleteProperty(process, "getBuiltinModule")
        else Object.defineProperty(process, "getBuiltinModule", own)
      })
  )

/**
 * A `node:ffi` whose `GetSystemDirectoryW` of `kernel32.dll` gives `folder`,
 * as Windows gives its system folder: written as UTF-16 into the buffer, its
 * length in characters returned.
 */
export const ffiGivingSystemFolder = (folder: string) => ({
  dlopen: () => ({
    functions: {
      GetSystemDirectoryW: (buffer: Buffer) => {
        buffer.write(folder, "utf16le")
        return folder.length
      }
    }
  })
})
