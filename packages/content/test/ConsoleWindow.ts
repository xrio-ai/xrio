// SPDX-License-Identifier: AGPL-3.0-only
// Whether a process has a console window on Windows, read from inside it, for
// the tests of what `xrio` starts there hidden; and the reading of a worker
// process the pool starts (`Workers.startProcess`), running this file, which
// answers whether it has one.
import * as NodeFfi from "@xrio-ai/driver/NodeFfi"
import { startProcess } from "../src/Workers.ts"

// What `node:ffi` takes for `GetConsoleWindow` of `kernel32.dll`: nothing, and it gives the window's handle.
const signatures = { GetConsoleWindow: { arguments: [], return: "uint64" } } as const

/** The part of `node:ffi` used here, which Node 24's types, the ones the packages compile against, do not declare. */
interface Ffi {
  readonly dlopen: (
    path: string,
    given: typeof signatures
  ) => { readonly functions: { readonly GetConsoleWindow: () => bigint } }
}

const isFfi = (module: object | undefined): module is Ffi =>
  module !== undefined && typeof Reflect.get(module, "dlopen") === "function"

/**
 * Whether this process has a console window, as `GetConsoleWindow` says:
 * the handle of the window of the console it is attached to, none where it
 * has no console or one with no window. Only on Windows, on a Node that has
 * `node:ffi`.
 */
export const hasConsoleWindow = (): boolean => {
  const ffi = NodeFfi.load()
  if (!isFfi(ffi)) throw new Error("this Node has no node:ffi")
  return ffi.dlopen("kernel32.dll", signatures).functions.GetConsoleWindow() !== 0n
}

/**
 * Whether a worker process the pool starts from this process has a console
 * window: one started as `Workers.startProcess` starts it, running this file,
 * which answers on its channel to this process.
 */
export const workerHasConsoleWindow = (): Promise<boolean> =>
  new Promise((resolve, reject) => {
    const worker = startProcess({ size: 1 }, new URL(import.meta.url))
    worker.once("message", (answer: { readonly consoleWindow: boolean }) => {
      resolve(answer.consoleWindow)
      worker.kill()
    })
    worker.once("exit", (code) => reject(new Error(`the worker exited with ${code} before it answered`)))
  })

if (import.meta.main && process.send !== undefined) {
  process.send({ consoleWindow: hasConsoleWindow() }, () => process.disconnect())
}
