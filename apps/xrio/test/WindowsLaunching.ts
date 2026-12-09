// SPDX-License-Identifier: AGPL-3.0-only
// What the cases of a browser's start and stop on Windows share: the launch
// `xrio` makes, a decoy taskkill.exe, a browser that never answers and
// starts a child, and stand-ins for node:ffi as the patched process spawner
// loads it to read the system folder.
import { Browser } from "@xrio-dev/driver"
import { systemPath } from "@xrio-dev/engine/test/Paths"
import { Duration, Effect } from "effect"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { win32 } from "node:path"
import { withVariable } from "./ProcessVariable.ts"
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
 * How long a stand-in these cases start lives, should nothing stop it: past
 * the 5 s a case waits for its browser to answer, so that one the stop
 * missed still runs when the case looks, and short, since nothing else ends
 * it. No case stops one by its process id, which Windows may by then have
 * given another process.
 */
const standInLife = 30_000

/**
 * How long, past `standInLife`, the end of a case waits for the stand-ins it
 * started to end, so that one the stop missed has ended by itself before its
 * folder is removed.
 */
const endedBound = standInLife + 10_000

/**
 * How many times Node's `rm` tries the folder's removal again, waiting 100 ms
 * longer each time, about 11 s in all: Windows refuses to delete a program's
 * file for a while after its process has ended, while it releases the image,
 * or while a scanner reads a new program.
 */
const removalRetries = 10

/**
 * A new folder for a case's stand-in programs, by the path the system
 * resolves it to, removed when the scope closes, with Node's `rm` trying
 * again on `EPERM` and `EBUSY` within `removalRetries`: never skipped, so
 * that a folder still refused then fails the case. Finalizers added after it,
 * as `silent` and `silentWithChild` add one that waits for their stand-ins to
 * end, run before it.
 */
export const programFolder = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(win32.join(tmpdir(), "xrio-launch-"))).pipe(Effect.flatMap(systemPath)),
  (folder) => Effect.promise(() => rm(folder, { recursive: true, maxRetries: removalRetries, retryDelay: 100 }))
)

/**
 * Waits until no process whose id is in `ids` runs, looked at by its id
 * every 100 ms, within `endedBound`, past which it ends the case with a
 * defect naming one that still runs: no case stops a stand-in by its id,
 * which Windows may by then have given another process.
 */
const ended = (ids: ReadonlyArray<number>) =>
  Effect.gen(function*() {
    const deadline = Date.now() + endedBound
    for (const id of ids) {
      while (running(id)) {
        if (Date.now() > deadline) {
          return yield* Effect.die(new Error(`the stand-in of process ${id} still runs ${endedBound} ms on`))
        }
        yield* Effect.sleep("100 millis")
      }
    }
    return undefined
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

/** The process ids a stand-in wrote to `file`, none before it has. */
const idsIn = (file: string) => () => existsSync(file) ? readFileSync(file, "utf8").split(" ").map(Number) : []

/**
 * A browser in `folder` that never answers, and ends by itself after
 * `standInLife`. Gives its path, and its process id, which it writes as it
 * starts: none before then. When the scope closes, it waits for the process
 * whose id it wrote to end (`ended`), before the folder's removal.
 */
export const silent = Effect.fn("WindowsLaunching.silent")(function*(folder: string) {
  const ids = win32.join(folder, "ids")
  const browser = win32.join(folder, "silent.exe")
  yield* windowsProgram(
    browser,
    `require("node:fs").writeFileSync(${JSON.stringify(ids)}, String(process.pid))\n`
      + `setTimeout(() => process.exit(0), ${standInLife})\n`
  )
  const read = idsIn(ids)
  yield* Effect.addFinalizer(() => ended(read()))
  return { browser, started: (): number | undefined => read()[0] }
})

/**
 * A browser in `folder` that never answers, and starts a child, as a
 * browser starts its own processes, each ending by itself after
 * `standInLife`. Gives its path, and the two process ids, the browser's and
 * its child's, which it writes once it has started the child: none before
 * then. When the scope closes, it waits for both to end (`ended`), before the
 * folder's removal.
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
  const read = idsIn(ids)
  yield* Effect.addFinalizer(() => ended(read()))
  return {
    browser,
    started: (): { readonly browser: number; readonly child: number } | undefined => {
      const [browserId, childId] = read()
      return browserId === undefined || childId === undefined ? undefined : { browser: browserId, child: childId }
    }
  }
})

/**
 * Runs `effect` with `node:ffi`, as `process.getBuiltinModule` gives it,
 * replaced by `ffi`: `undefined` for a Node that has none. A launch on
 * Windows first reads `LOCALAPPDATA` as Windows reads it, through `node:ffi`,
 * once a process, and is refused where it cannot: so a launch of a program
 * that does not exist reads it first, through the real module, and fails as
 * the program's file is read, before anything starts; only the process
 * spawner's read of the system folder, as it stops a browser, is given
 * `ffi`. The cases rely on that order: on the driver keeping the functions it
 * opened through it for the rest of the process, so that their launch reads no
 * `node:ffi` but the spawner's. Both that launch and `effect` run with
 * `LOCALAPPDATA` set to a new folder with a `Temp` folder in it, where the
 * missing program is named too, so that their sweeps reach only what they
 * made, never this user's own launches; the folder is removed afterwards, as
 * `programFolder` removes its own.
 */
export const withFfi = <A, E, R>(ffi: object | undefined, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(async () => {
      const local = await mkdtemp(win32.join(tmpdir(), "xrio-local-"))
      await mkdir(win32.join(local, "Temp"))
      return local
    }),
    (local) =>
      withVariable(
        "LOCALAPPDATA",
        local,
        Effect.acquireUseRelease(
          Effect.gen(function*() {
            const missing = win32.join(local, "missing.exe")
            const read = yield* Effect.flip(Effect.scoped(Browser.launch(launchOptions(missing, "5 seconds"))))
            // Refused as its file is read, before anything is started, so that the spawner reads no system folder yet.
            if (!read.message.startsWith(`Could not start the browser at ${missing}`)) {
              return yield* Effect.die(`the launch folder was not read first: ${read.message}`)
            }
            return yield* Effect.sync(() => {
              // Put back as it was, the very function, once `effect` has run.
              const own = Object.getOwnPropertyDescriptor(process, "getBuiltinModule")
              const load = process.getBuiltinModule.bind(process)
              const replaced: typeof process.getBuiltinModule = (id: string) => id === "node:ffi" ? ffi : load(id)
              process.getBuiltinModule = replaced
              return own
            })
          }),
          () => effect,
          (own) =>
            Effect.sync(() => {
              if (own === undefined) Reflect.deleteProperty(process, "getBuiltinModule")
              else Object.defineProperty(process, "getBuiltinModule", own)
            })
        )
      ),
    (local) => Effect.promise(() => rm(local, { recursive: true, maxRetries: removalRetries, retryDelay: 100 }))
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
