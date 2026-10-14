// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, FileSystem, Schema } from "effect"
import { launch } from "./Launch.ts"

/** What the GPU process reports of itself, in `SystemInfo.getInfo`. */
const GpuAttributes = Schema.Struct({ sandboxed: Schema.Boolean, glRenderer: Schema.String })

/** A field of a `/proc` status file. */
const statusField = (status: string, name: string) => status.match(new RegExp(`^${name}:\\s*(.*)$`, "mu"))?.[1]

/**
 * Each thread of a process, by its name and the kernel's seccomp mode for it,
 * where 2 is a system call filter. A thread that ends while it is read is left
 * out; any other failure to read one fails.
 */
const threads = Effect.fn("GpuSandbox.threads")(function*(pid: number) {
  const fileSystem = yield* FileSystem.FileSystem
  const ids = yield* fileSystem.readDirectory(`/proc/${pid}/task`)
  const statuses = yield* Effect.forEach(
    ids,
    (id) =>
      fileSystem.readFileString(`/proc/${pid}/task/${id}/status`).pipe(Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(undefined)
      ))
  )
  return statuses.flatMap((status) =>
    status === undefined ? [] : [{ name: statusField(status, "Name"), seccomp: statusField(status, "Seccomp") }]
  )
})

/**
 * SwiftShader's worker threads, which its scheduler names `Thread<00>` and on,
 * and ANGLE's cleanup thread: threads GL starts before the sandbox does.
 */
const startedByGl = (name: string | undefined) => name === "ANGLE-GC" || /^Thread<\d+>$/u.test(name ?? "")

layer(NodeServices.layer, { excludeTestServices: true })("GpuSandbox", (it) => {
  // Patch "Start the GPU sandbox over SwiftShader's threads". GL here is ANGLE
  // on SwiftShader, whose threads start before the sandbox; without the patch,
  // the driver's --gpu-sandbox-failures-fatal stops the GPU process, and the
  // browser's fallback without GL fails the renderer check.
  it.effect("the headless GPU process runs GL on SwiftShader with every thread under its system call filter", () =>
    Effect.gen(function*() {
      const connection = yield* launch()
      const { gpu } = yield* connection.send("SystemInfo.getInfo", {})
      const attributes = yield* Schema.decodeUnknownEffect(GpuAttributes)(gpu.auxAttributes)
      assert.include(attributes.glRenderer, "SwiftShader")
      assert.isTrue(attributes.sandboxed)

      const { processInfo } = yield* connection.send("SystemInfo.getProcessInfo", {})
      const gpuProcesses = processInfo.filter((info) => info.type === "GPU")
      assert.lengthOf(gpuProcesses, 1, JSON.stringify(processInfo))
      const gpuProcess = gpuProcesses[0]
      assert.isDefined(gpuProcess)
      const all = yield* threads(gpuProcess.id)
      assert.isTrue(all.some((thread) => startedByGl(thread.name)), JSON.stringify(all))
      assert.deepStrictEqual(all.filter((thread) => thread.seccomp !== "2"), [])
    }).pipe(Effect.scoped))
})
