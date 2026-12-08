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

/** How long a stand-in these cases start lives, at most, should nothing stop it. */
const standInLife = 120_000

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
 * The process ids a stand-in wrote to `file`, read once it has, stopped when
 * the scope closes where still running, by those ids, which are the
 * stand-ins' own, so that none outlives its case, whatever the case found.
 */
const startedIn = Effect.fn("WindowsLaunching.startedIn")(function*(file: string) {
  const read = () => existsSync(file) ? readFileSync(file, "utf8").split(" ").map(Number) : []
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const pid of read()) {
        if (running(pid)) process.kill(pid)
      }
    })
  )
  return read
})

/**
 * A browser in `folder` that never answers, and ends by itself after
 * `standInLife`. Gives its path, and its process id, read once it has
 * started; stopped when the scope closes, should it still run.
 */
export const silent = Effect.fn("WindowsLaunching.silent")(function*(folder: string) {
  const ids = win32.join(folder, "ids")
  const browser = win32.join(folder, "silent.exe")
  yield* windowsProgram(
    browser,
    `require("node:fs").writeFileSync(${JSON.stringify(ids)}, String(process.pid))\n`
      + `setTimeout(() => process.exit(0), ${standInLife})\n`
  )
  const read = yield* startedIn(ids)
  return { browser, started: () => read()[0] ?? 0 }
})

/**
 * A browser in `folder` that never answers, and starts a child, as a
 * browser starts its own processes, each ending by itself after
 * `standInLife`. Gives its path, and the two process ids, the browser's and
 * its child's, read once it has started them; both stopped when the scope
 * closes, should either still run.
 */
export const silentWithChild = Effect.fn("WindowsLaunching.silentWithChild")(function*(folder: string) {
  const child = win32.join(folder, "child.exe")
  yield* windowsProgram(child, `setTimeout(() => process.exit(0), ${standInLife})\n`)
  const ids = win32.join(folder, "ids")
  const browser = win32.join(folder, "silent.exe")
  yield* windowsProgram(
    browser,
    `const started = require("node:child_process").spawn(${JSON.stringify(child)}, { stdio: "ignore" })\n`
      + `started.on("spawn", () => require("node:fs").writeFileSync(${
        JSON.stringify(ids)
      }, \`\${process.pid} \${started.pid}\`))\n`
      + `setTimeout(() => process.exit(0), ${standInLife})\n`
  )
  const read = yield* startedIn(ids)
  return {
    browser,
    started: () => {
      const [browserId = 0, childId = 0] = read()
      return { browser: browserId, child: childId }
    }
  }
})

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
