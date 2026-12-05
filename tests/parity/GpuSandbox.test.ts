// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { launch } from "./Launch.ts"
import { sandboxedThreads } from "./Seccomp.ts"
import { onLinux, skipAllUnless, withoutSeccomp } from "./Skips.ts"

/** What the GPU process reports of itself, in `SystemInfo.getInfo`. */
const GpuAttributes = Schema.Struct({ sandboxed: Schema.Boolean, glRenderer: Schema.String })

/**
 * SwiftShader's worker threads, which its scheduler names `Thread<00>` and on,
 * and ANGLE's cleanup thread: threads GL starts before the sandbox does.
 */
const startedByGl = (name: string | undefined) => name === "ANGLE-GC" || /^Thread<\d+>$/u.test(name ?? "")

layer(NodeServices.layer, { excludeTestServices: true })("GpuSandbox", (it) => {
  skipAllUnless(onLinux, withoutSeccomp)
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

      const { threads } = yield* sandboxedThreads(connection, "GPU")
      assert.isTrue(threads.some((thread) => startedByGl(thread.name)), JSON.stringify(threads))
    }).pipe(Effect.scoped))
})
