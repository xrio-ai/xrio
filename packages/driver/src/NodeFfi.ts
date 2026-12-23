// SPDX-License-Identifier: AGPL-3.0-only
// How the driver, the Engine and the command load Node's own foreign function
// interface, `node:ffi`, which Node 26.1 added, so that none of them prints
// Node's warning that the module is experimental. Node gives that warning
// once a thread, not once a process, since a worker thread has a `process`
// of its own: a load that lets it through in any thread prints it again
// there, as the driver's worker of its calls on Windows once did.

/** Whether a warning Node emits is the one it gives as `node:ffi` first loads in a thread. */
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
 * `node:ffi`, or `undefined` where this Node has none, as Node 24 has none,
 * loaded without the warning Node prints as it first loads it in a thread:
 * the warning is for the code that calls it, which here keeps to the calls
 * its tests run on each system, and a user can do nothing about it. Node
 * emits it while the module loads, through the thread's
 * `process.emitWarning`, so only that warning, and only while this loads, is
 * held back, and the very function is put back after; any other warning,
 * emitted then or later, is printed as before. Since Node gives it once a
 * thread, no later load in the same thread prints it either. The
 * workspace's patch of Effect's process spawner copies this hold
 * (`patchedDependencies` in `pnpm-workspace.yaml`): a change here is made
 * there too.
 */
export const load = (): object | undefined => {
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
