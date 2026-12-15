// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Schedule, Schema } from "effect"
import { browserEventBound, launch, type Launched } from "./Launch.ts"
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
 * Reads whether a process runs in macOS's sandbox, as the system answers:
 * `sandbox_check(pid, NULL, SANDBOX_FILTER_NONE)` gives 1 for a process in
 * one, the reading Chromium's `Seatbelt::IsSandboxed` makes of its own
 * process. The function takes further arguments only with a filter, so it is
 * called with its three named ones. The library is opened once, for every
 * reading the case makes. Node warns once, as `node:ffi` loads, that the
 * module is experimental.
 */
const sandboxReader = Effect.fn("MacSandbox.sandboxReader")(function*() {
  const module = process.getBuiltinModule("node:ffi")
  if (!isFfi(module)) {
    return yield* new MacSandboxTestError({
      message: `Node ${process.version} has no node:ffi to read the sandbox with`
    })
  }
  const { sandbox_check } = yield* Effect.try({
    try: () => module.dlopen("/usr/lib/system/libsystem_sandbox.dylib", signatures).functions,
    catch: (cause) => new MacSandboxTestError({ message: `libsystem_sandbox could not be opened: ${String(cause)}` })
  })
  return Effect.fn("MacSandbox.sandboxed")(function*(pid: number) {
    const answer = yield* Effect.try({
      try: () => sandbox_check(pid, 0n, 0),
      catch: (cause) => new MacSandboxTestError({ message: `sandbox_check(${pid}) failed: ${String(cause)}` })
    })
    if (answer !== 0 && answer !== 1) {
      return yield* new MacSandboxTestError({ message: `sandbox_check(${pid}) gave ${answer}` })
    }
    return answer === 1
  })
})

/**
 * How long a child is given to enter the sandbox once it is listed: some
 * 250 times the longest it took on the Apple silicon Mac this was measured
 * on, where a child that read as in no sandbox as it was listed read as in
 * it 2 to 8 ms later.
 */
const enteringBound = "2 seconds"

/**
 * Whether a child process has entered macOS's sandbox, read again every 10
 * ms while it reads as in none, for up to `enteringBound`, and once more
 * after it. A child enters the sandbox in a static initializer of the first
 * library it loads, before any code of Chromium's framework runs in it, as
 * soon as it has read the policy the browser sends it after the spawn. The
 * browser lists the process from the spawn on, so a reading taken in those
 * first milliseconds finds it in no sandbox. A child that still reads so
 * after the bound fails the case.
 */
const enteredSandbox = (sandboxed: (pid: number) => Effect.Effect<boolean, MacSandboxTestError>, pid: number) =>
  sandboxed(pid).pipe(
    Effect.repeat({ schedule: Schedule.spaced("10 millis"), until: (inSandbox) => inSandbox }),
    Effect.timeoutOrElse({ duration: enteringBound, orElse: () => sandboxed(pid) })
  )

/** The types of process `SystemInfo.getProcessInfo` names that each run in the sandbox. */
const sandboxedTypes = ["renderer", "GPU", "network.mojom.NetworkService"]

/**
 * The browser's processes once it lists one of each of `sandboxedTypes`,
 * asked again every 100 ms for as long as the parity harness waits for an
 * event that should come; past that, fails naming the types it never listed.
 */
const untilListed = Effect.fn("MacSandbox.untilListed")(function*(connection: Launched) {
  // The last listing, kept outside the pipeline for the failure's message,
  // which the timeout writes once the repeat has stopped.
  let listed: ReadonlyArray<{ readonly type: string; readonly id: number }> = []
  const missing = () => sandboxedTypes.filter((type) => !listed.some((info) => info.type === type))
  return yield* connection.send("SystemInfo.getProcessInfo", {}).pipe(
    Effect.map(({ processInfo }) => {
      listed = processInfo
      return processInfo
    }),
    Effect.repeat({ schedule: Schedule.spaced("100 millis"), until: () => missing().length === 0 }),
    Effect.timeoutOrElse({
      duration: browserEventBound,
      orElse: () =>
        Effect.fail(
          new MacSandboxTestError({
            message: `The browser listed no ${missing().join(", ")} process: ${
              JSON.stringify(listed.map((info) => [info.type, info.id]))
            }`
          })
        )
    })
  )
})

layer(NodeServices.layer, { excludeTestServices: true })("MacSandbox", (it) => {
  skipAllUnless(onMac, withoutSeatbelt)
  // On macOS each of Chromium's child processes enters its sandbox as it
  // starts: a renderer stops at a check of its own unless it was started
  // without the sandbox, which the Engine never asks. This case reads it of
  // the processes the system can name, and the browser's own process and this
  // test's, which run in none, show that the reading can say so.
  it.effect("each renderer, the GPU process and the network service run in macOS's sandbox, and the browser's own process does not", () =>
    Effect.gen(function*() {
      const sandboxed = yield* sandboxReader()
      const connection = yield* launch()
      yield* connection.send("Target.createTarget", { url: "about:blank" })
      const processes = yield* untilListed(connection)
      const listed = JSON.stringify(processes.map((info) => [info.type, info.id]))
      const browserProcess = processes.find((info) => info.type === "browser")
      assert.isDefined(browserProcess, listed)
      assert.isFalse(yield* sandboxed(browserProcess.id), `the browser's own process reads as in no sandbox: ${listed}`)
      assert.isFalse(yield* sandboxed(process.pid), "this test's process reads as in no sandbox")
      for (const child of processes.filter((info) => sandboxedTypes.includes(info.type))) {
        assert.isTrue(
          yield* enteredSandbox(sandboxed, child.id),
          `${child.type} ${child.id} runs in the sandbox: ${listed}`
        )
      }
    }).pipe(Effect.scoped))
})
