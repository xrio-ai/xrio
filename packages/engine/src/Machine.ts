// SPDX-License-Identifier: AGPL-3.0-only
import { Context, Effect, Option } from "effect"
import { availableParallelism, totalmem } from "node:os"
import { buildLibraryFolder, presentsPersonasOn } from "./PersonaBuilds.ts"
import * as PersonaLibrary from "./PersonaLibrary.ts"
import { type Host, machineWarning, memoryBucket } from "./PersonaSelection.ts"

export { presentsPersonasOn } from "./PersonaBuilds.ts"

/**
 * The machine this process runs on, which a Session's device never
 * outclasses, as the browser admits it: Node's processor count applies the
 * CPU affinity mask the browser's does, and a container's CPU limit besides,
 * which the browser's does not, so a device claims no more threads than
 * either; and Node's total memory is the physical memory the browser
 * buckets, which a container's memory limit does not lower. Read when asked,
 * not as the module loads, so that a startup snapshot keeps no machine's.
 */
export const thisMachine = (): Host => ({
  threads: availableParallelism(),
  architecture: process.arch === "arm64" ? "arm" : "x86",
  memory: memoryBucket(totalmem())
})

/**
 * The machine Personas are drawn for, `thisMachine` unless a test gives
 * another, as one too small for every Windows device, which the machine it
 * runs on is not: the Session pool's where its options name none, and
 * `machineWarningFor`'s.
 */
export const Machine = Context.Reference<Host>("xrio/engine/Machine", { defaultValue: thisMachine })

/**
 * What Sessions present with the build of Xrio Browser at `executablePath`
 * on this machine (`Machine`), where its Persona library's default does not
 * fit it (`PersonaSelection.machineWarning`): so that a command can say,
 * before the first Session, that they present Linux rather than Windows, or
 * that none can start, and why. None where the default fits, on a
 * `platform` whose browser presents no Persona (`presentsPersonasOn`), and
 * for a browser with no library that can be read, as Chrome, whose Sessions
 * present the machine, or a build the Engine refuses as it starts. The
 * library is read as files alone, so that a browser of any version is told.
 */
export const machineWarningFor = Effect.fn("Machine.machineWarningFor")(function*(
  executablePath: string,
  platform: NodeJS.Platform = process.platform
) {
  if (!presentsPersonasOn(platform)) return undefined
  const machine = yield* Machine
  const library = yield* buildLibraryFolder(executablePath).pipe(Effect.flatMap(PersonaLibrary.read), Effect.option)
  return Option.isNone(library) || library.value.length === 0
    ? undefined
    : machineWarning(library.value.map(([, entry]) => entry), machine)
})
