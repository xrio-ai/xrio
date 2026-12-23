// SPDX-License-Identifier: AGPL-3.0-only
// How a process was started on Windows, read from inside it, for the tests
// of what `xrio` starts there hidden: whether it has a console window, and
// whether its starter asked for no window to show, as Node does for a child
// started with `windowsHide`; and the same of a worker process the pool
// starts (`Workers.startProcess`), running this file, which answers on its
// channel to the process that started it.
import * as NodeFfi from "@xrio-ai/driver/NodeFfi"
import { startProcess } from "../src/Workers.ts"

// What `node:ffi` takes for the functions of `kernel32.dll` used here: the handle of this process's console window;
// and this process's `STARTUPINFOW`, which `GetStartupInfoW` writes into a buffer.
const signatures = {
  GetConsoleWindow: { arguments: [], return: "uint64" },
  GetStartupInfoW: { arguments: ["buffer"], return: "void" }
} as const

/** The functions above, as `node:ffi` opens them. */
interface Kernel {
  readonly GetConsoleWindow: () => bigint
  readonly GetStartupInfoW: (information: Buffer) => void
}

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: (path: string, given: typeof signatures) => { readonly functions: Kernel }
}

const isFfi = (module: object | undefined): module is Ffi =>
  module !== undefined && typeof Reflect.get(module, "dlopen") === "function"

// From the Windows SDK's `processthreadsapi.h` and `winuser.h`: a 64-bit `STARTUPINFOW`'s size, and where its
// `dwFlags` and `wShowWindow` are; the flag that says `wShowWindow` holds; and the value of `wShowWindow` that shows
// no window, which libuv gives a child started with `windowsHide`, and `SW_SHOWDEFAULT` to one started without it.
const STARTUPINFO_SIZE = 104
const FLAGS_AT = 60
const SHOW_WINDOW_AT = 64
const STARTF_USESHOWWINDOW = 0x1
const SW_HIDE = 0

/**
 * How a process was started, as Windows gives it to the process itself; or,
 * where it could not be read, why, which a test that expects the reading
 * shows in its place.
 */
export type WindowsStart = {
  /** Whether it has a console window: `GetConsoleWindow`'s handle, none where it has no console or one with no window. */
  readonly consoleWindow: boolean
  /** Whether its starter asked for no window to show: `STARTF_USESHOWWINDOW` with `SW_HIDE` in its `STARTUPINFOW`. */
  readonly startedHidden: boolean
} | { readonly unread: string }

/** How this process was started. Only on Windows, on a Node that has `node:ffi`. */
export const windowsStart = (): WindowsStart => {
  const ffi = NodeFfi.load()
  if (!isFfi(ffi)) return { unread: "this Node has no node:ffi" }
  // A read that throws would end the process before it gave its record, and the test would lose why.
  try {
    const kernel = ffi.dlopen("kernel32.dll", signatures).functions
    const information = Buffer.alloc(STARTUPINFO_SIZE)
    information.writeUInt32LE(STARTUPINFO_SIZE, 0)
    kernel.GetStartupInfoW(information)
    return {
      consoleWindow: kernel.GetConsoleWindow() !== 0n,
      startedHidden: (information.readUInt32LE(FLAGS_AT) & STARTF_USESHOWWINDOW) !== 0
        && information.readUInt16LE(SHOW_WINDOW_AT) === SW_HIDE
    }
  } catch (cause) {
    return { unread: `kernel32.dll could not be read: ${String(cause)}` }
  }
}

/**
 * How a worker process the pool starts from this process was started: one
 * started as `Workers.startProcess` starts it, running this file, which
 * answers on its channel to this process.
 */
export const workerStart = (): Promise<WindowsStart> =>
  new Promise((resolve) => {
    const worker = startProcess({ size: 1 }, new URL(import.meta.url))
    worker.once("message", (answer: WindowsStart) => {
      resolve(answer)
      worker.kill()
    })
    // Once it has answered, its answer stands: a promise resolves once.
    worker.once("exit", (code) => resolve({ unread: `the worker exited with ${code} before it answered` }))
    // A worker Node cannot start gives `error` and no `exit`.
    worker.once("error", (cause) => resolve({ unread: `the worker could not start: ${String(cause)}` }))
  })

if (import.meta.main && process.send !== undefined) {
  process.send(windowsStart(), () => process.disconnect())
}
