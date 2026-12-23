// SPDX-License-Identifier: AGPL-3.0-only
import { SessionPool } from "@xrio-ai/engine"
import { Effect } from "effect"
import { writeOwnOutput } from "./Output.ts"

/**
 * Says, on standard output, what Sessions present with the build of Xrio
 * Browser at `executablePath` where this machine is too small for its
 * Persona library's default, that they present Linux rather than Windows or
 * that none can start, and why (`SessionPool.machineWarningFor`); nothing
 * where it is not. A warning only: `xrio browser install` and `xrio status`
 * say it before the first Session, and end as they would without it.
 */
export const sayMachineWarning = Effect.fn("MachineWarning.sayMachineWarning")(function*(executablePath: string) {
  const warning = yield* SessionPool.machineWarningFor(executablePath)
  if (warning !== undefined) yield* writeOwnOutput(warning)
})
