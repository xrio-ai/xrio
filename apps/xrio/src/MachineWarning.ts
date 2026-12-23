// SPDX-License-Identifier: AGPL-3.0-only
import { machineWarningFor } from "@xrio-ai/engine/Machine"
import { Duration, Effect, Option } from "effect"
import { writeOwnOutput } from "./Output.ts"
import { browserFileOf } from "./Settings.ts"

/**
 * How long a command looks for what Sessions present before it goes on
 * without saying (`sayMachineWarning`): the look reads the settings, the
 * browser's folder and its library's files, which a share that stalls would
 * hold forever, and the warning is no reason for a command to wait on it.
 */
export const machineWarningWait = Duration.seconds(5)

/**
 * What Sessions present with the browser `named`, as a setting names it or
 * as the default build's path, where this machine is too small for its
 * Persona library's default (`machineWarningFor`): the file found as the
 * Engine launches it (`browserFileOf`), so that a name alone is the file
 * `PATH` holds of it. None where the default fits, or where no file of that
 * name is found, which the Engine refuses as it starts.
 */
export const machineWarningOf = Effect.fn("MachineWarning.machineWarningOf")(function*(named: string) {
  const file = yield* browserFileOf(named).pipe(Effect.option)
  return Option.isNone(file) ? undefined : yield* machineWarningFor(file.value)
})

/**
 * Says, on standard output, after `before`, what Sessions present with the
 * browser `browser` finds, the one the settings name or the build installed,
 * where this machine is too small for its Persona library's default
 * (`machineWarningOf`); nothing where it is not, where `browser` finds none
 * or fails, or where finding the browser and its warning together take
 * longer than `machineWarningWait`, as a resolution of the default build on
 * a share that stalls would. A warning only: `xrio browser install` and
 * `xrio status` say it before the first Session, and a line that cannot be
 * written, as to an output already closed, ends neither, nor skips what
 * they do after it.
 */
export const sayMachineWarning = Effect.fn("MachineWarning.sayMachineWarning")(function*<E, R>(
  browser: Effect.Effect<Option.Option<string>, E, R>,
  before: string = ""
) {
  const warning = yield* browser.pipe(
    Effect.flatMap((named) => Option.isNone(named) ? Effect.succeed(undefined) : machineWarningOf(named.value)),
    Effect.timeoutOption(machineWarningWait),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined)
  )
  if (warning !== undefined) yield* writeOwnOutput(`${before}${warning}`).pipe(Effect.ignore)
})
