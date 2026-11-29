// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, Redacted } from "effect"
import type { FoundEngine } from "../src/Finder.ts"
import * as ProcessState from "../src/ProcessState.ts"

/** For `engineAt`: a record that names no process-id namespace, as one written before records named it. */
export const noPidNamespace = null

/**
 * An Engine found running as the process `pid`, at a URL nothing is sent to,
 * with the start, boot and process-id namespace its record gives, if any: its
 * namespace this process's own unless given, none with `noPidNamespace`, and
 * its time namespace this process's own unless given, as `xrio serve` writes
 * it. With neither a start nor a boot, its id alone decides whether it has
 * ended (`EngineCommands.endsWithin`).
 */
export const engineAt = (
  pid: number,
  record: {
    readonly started?: string
    readonly boot?: string
    readonly pidNamespace?: string | typeof noPidNamespace
    readonly timeNamespace?: string
  } = {}
): FoundEngine => {
  const pidNamespace = record.pidNamespace === undefined
    ? Effect.runSync(ProcessState.currentPidNamespace())
    : record.pidNamespace ?? undefined
  const timeNamespace = record.timeNamespace ?? Effect.runSync(ProcessState.currentTimeNamespace())
  return {
    url: "http://127.0.0.1:1",
    pid,
    key: Redacted.make("not-sent"),
    instance: "",
    ...(record.started === undefined ? {} : { started: record.started }),
    ...(record.boot === undefined ? {} : { boot: record.boot }),
    ...(pidNamespace === undefined ? {} : { pidNamespace }),
    ...(timeNamespace === undefined ? {} : { timeNamespace })
  }
}
