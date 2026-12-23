// SPDX-License-Identifier: AGPL-3.0-only
import { machineWarningFor } from "@xrio-ai/engine/Machine"
import { Effect, Option } from "effect"
import { writeOwnOutput } from "./Output.ts"
import { browserFileOf } from "./Settings.ts"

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
 * browser `named` where this machine is too small for its Persona library's
 * default (`machineWarningOf`), and nothing where it is not. A warning
 * only: `xrio browser install` and `xrio status` say it before the first
 * Session, and a line that cannot be written, as to an output already
 * closed, ends neither, nor skips what they do after it.
 */
export const sayMachineWarning = Effect.fn("MachineWarning.sayMachineWarning")(function*(
  named: string,
  before: string = ""
) {
  const warning = yield* machineWarningOf(named)
  if (warning !== undefined) yield* writeOwnOutput(`${before}${warning}`).pipe(Effect.ignore)
})
