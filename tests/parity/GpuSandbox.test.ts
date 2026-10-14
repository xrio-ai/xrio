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
 * How many seccomp filters the kernel applies to a thread, from its status
 * file. Inside a container, every thread also carries the container's own, so
 * only a count above the browser process's, which Chromium leaves without a
 * filter, shows Chromium's.
 */
const filterCount = (status: string) => {
  const count = statusField(status, "Seccomp_filters")
  return count === undefined ? undefined : Number(count)
}

/**
 * Each thread of a process, by its name and its count of seccomp filters. A
 * thread that ends while it is read is left out; any other failure to read one
 * fails.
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
    status === undefined ? [] : [{ name: statusField(status, "Name"), filterCount: filterCount(status) }]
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
      const only = (type: string) => {
        const found = processInfo.filter((info) => info.type === type)
        assert.lengthOf(found, 1, JSON.stringify(processInfo))
        return found[0]
      }
      const browserProcess = only("browser")
      const gpuProcess = only("GPU")
      assert.isDefined(browserProcess)
      assert.isDefined(gpuProcess)
      const fileSystem = yield* FileSystem.FileSystem
      const browserFilterCount = filterCount(yield* fileSystem.readFileString(`/proc/${browserProcess.id}/status`))
      assert.isDefined(browserFilterCount, "the kernel reports each thread's Seccomp_filters")
      const all = yield* threads(gpuProcess.id)
      assert.isTrue(all.some((thread) => startedByGl(thread.name)), JSON.stringify(all))
      assert.deepStrictEqual(
        all.filter((thread) => thread.filterCount === undefined || thread.filterCount <= browserFilterCount),
        [],
        `every thread has more filters than the browser process's ${browserFilterCount}`
      )
    }).pipe(Effect.scoped))
})
