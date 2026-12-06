// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Schedule, Schema } from "effect"
import { launch } from "./Launch.ts"
import { onMac, skipAllUnless, withoutSeatbelt } from "./Skips.ts"

class MacSandboxTestError extends Schema.TaggedError<MacSandboxTestError>()("MacSandboxTestError", {
  message: Schema.String
}) {}

// The part of `node:ffi` this case calls. The packages compile against the
// types of Node 24, which has no such module, so they declare none.
const signatures = { sandbox_check: { arguments: ["int32", "pointer", "int32"], return: "int32" } } as const
interface Ffi {
  readonly dlopen: (
    path: string,
    given: typeof signatures
  ) => { readonly functions: { readonly sandbox_check: (pid: number, operation: bigint, type: number) => number } }
}
const isFfi = (module: object | undefined): module is Ffi =>
  module !== undefined && typeof Reflect.get(module, "dlopen") === "function"

/**
 * Whether the process `pid` runs in macOS's sandbox, as the system answers:
 * `sandbox_check(pid, NULL, SANDBOX_FILTER_NONE)` gives 1 for a process in
 * one, the reading Chromium's `Seatbelt::IsSandboxed` makes of its own
 * process. The function takes further arguments only with a filter, so it is
 * called with its three named ones. Node warns once, as `node:ffi` loads,
 * that the module is experimental.
 */
const sandboxed = Effect.fn("MacSandbox.sandboxed")(function*(pid: number) {
  const module = process.getBuiltinModule("node:ffi")
  if (!isFfi(module)) {
    return yield* new MacSandboxTestError({
      message: `Node ${process.version} has no node:ffi to read the sandbox with`
    })
  }
  const { sandbox_check } = module.dlopen("/usr/lib/system/libsystem_sandbox.dylib", signatures).functions
  const answer = sandbox_check(pid, 0n, 0)
  if (answer !== 0 && answer !== 1) {
    return yield* new MacSandboxTestError({ message: `sandbox_check(${pid}) gave ${answer}` })
  }
  return answer === 1
})

/** The types of process `SystemInfo.getProcessInfo` names that each run in the sandbox. */
const sandboxedTypes = ["renderer", "GPU", "network.mojom.NetworkService"]

layer(NodeServices.layer, { excludeTestServices: true })("MacSandbox", (it) => {
  skipAllUnless(onMac, withoutSeatbelt)
  // On macOS each of Chromium's child processes enters its sandbox as it
  // starts: a renderer stops at a check of its own unless it was started
  // without the sandbox, which the Engine never asks. This case reads it of
  // the processes the system can name, and the browser's own process and this
  // test's, which run in none, show that the reading can say so.
  it.effect("each renderer, the GPU process and the network service run in macOS's sandbox, and the browser's own process does not", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      yield* connection.send("Target.createTarget", { url: "about:blank" })
      const processes = yield* connection.send("SystemInfo.getProcessInfo", {}).pipe(
        Effect.map(({ processInfo }) => processInfo),
        Effect.filterOrFail((processInfo) =>
          sandboxedTypes.every((type) => processInfo.some((info) => info.type === type))
        ),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 })
      )
      const listed = JSON.stringify(processes.map((info) => [info.type, info.id]))
      const browserProcess = processes.find((info) => info.type === "browser")
      assert.isDefined(browserProcess, listed)
      assert.isFalse(yield* sandboxed(browserProcess.id), `the browser's own process reads as in no sandbox: ${listed}`)
      assert.isFalse(yield* sandboxed(process.pid), "this test's process reads as in no sandbox")
      for (const child of processes.filter((info) => sandboxedTypes.includes(info.type))) {
        assert.isTrue(yield* sandboxed(child.id), `${child.type} ${child.id} runs in the sandbox: ${listed}`)
      }
    }).pipe(Effect.scoped))
})
