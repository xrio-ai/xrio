// SPDX-License-Identifier: AGPL-3.0-only
import { firstFfiRelease } from "xrio-contract/windows"

// How the Engine loads Node's own foreign function interface, `node:ffi`,
// which Node 26.1 added, for the calls into the operating system that no
// module of Node's makes: which processes hold a machine's sockets; and on
// Windows, the owner and the access list of the state directory, the browser
// directory, all they hold and the folders they are in, the account the
// Engine runs as, the private folders it makes, and the key file's move into
// place. Node 24, the oldest Node the packages take, has no such
// module, so each caller checks the module for the part it uses.

/** Whether a warning Node emits is the one it gives, once a process, as `node:ffi` first loads. */
const isFfiWarning = (warning: string | Error, rest: ReadonlyArray<unknown>) => {
  const [options] = rest
  const type = typeof options === "string"
    ? options
    : typeof options === "object" && options !== null && "type" in options
    ? options.type
    : warning instanceof Error
    ? warning.name
    : undefined
  return type === "ExperimentalWarning" && (warning instanceof Error ? warning.message : warning).startsWith("FFI ")
}

/**
 * `node:ffi`, or `undefined` where this Node has none, loaded without the
 * warning Node prints as it first loads it, that the module is experimental:
 * the warning is for the code that calls it, which here keeps to the calls
 * its tests run on each system, and a user of the Engine can do nothing
 * about it. Node emits it while the module loads, through
 * `process.emitWarning`, so only that warning, and only while this loads, is
 * held back; and since Node gives it once a process, no later load prints it
 * either. The workspace's patch of Effect's process spawner copies this hold
 * (`patchedDependencies` in `pnpm-workspace.yaml`): a change here is made
 * there too.
 */
export const load = (): object | undefined => {
  // Put back as it was, the very function, once the module has loaded.
  const own = Object.getOwnPropertyDescriptor(process, "emitWarning")
  const emitWarning = process.emitWarning.bind(process)
  const withoutFfiWarning: typeof process.emitWarning = (warning: string | Error, ...rest: Array<unknown>) => {
    if (!isFfiWarning(warning, rest)) Reflect.apply(emitWarning, process, [warning, ...rest])
  }
  process.emitWarning = withoutFfiWarning
  try {
    return process.getBuiltinModule("node:ffi")
  } finally {
    if (own === undefined) Reflect.deleteProperty(process, "emitWarning")
    else Object.defineProperty(process, "emitWarning", own)
  }
}

/**
 * Whether `module`, `node:ffi` as this Node loads it, holds `dlopen` and each
 * function `more` names: false where this Node has none. Each caller narrows
 * by it to the signatures it opens a library by, which it does not read.
 * The contract's `hasFfi`, which its reads on Windows take, asks the same of
 * `toBuffer` and `getRawPointer`, and a change to one is made to both.
 */
export const offers = (module: object | undefined, ...more: ReadonlyArray<string>): boolean =>
  module !== undefined && ["dlopen", ...more].every((name) => typeof Reflect.get(module, name) === "function")

/**
 * Why `who`, as "On Windows, the Engine" names it, cannot run on Node
 * `version`, which has no `node:ffi`: the release it needs, the contract's
 * `firstFfiRelease`, which a client's refusal names too, then `use`, what it
 * does through `node:ffi`, so that each refusal names the release alike.
 */
export const needed = (who: string, version: string, use: string) =>
  `${who} needs Node ${firstFfiRelease} or later, and this is Node ${version}: ${use}`

/**
 * Why `xrio` cannot run on Windows on Node `version`, as
 * `process.versions.node` gives it, which has no `node:ffi`, or one without
 * the functions the calls on Windows use: the one reason a refusal gives,
 * naming the release needed, the same whether `xrio` refuses to start or an
 * Engine refuses its state directory.
 */
export const windowsNeeds = (version: string) =>
  needed(
    "on Windows, xrio",
    version,
    "it reads the access lists of the state directory, the browser directory and all they hold, and who owns them "
      + "and the folders they are in, through functions of Node's node:ffi that this Node does not have"
  )
