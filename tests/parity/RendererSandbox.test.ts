// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Effect, FileSystem, Schedule } from "effect"
import { launch } from "./Launch.ts"
import { filteredThreads } from "./Seccomp.ts"
import { onLinux, skipAllUnless, withoutSeccomp } from "./Skips.ts"

layer(NodeServices.layer, { excludeTestServices: true })("RendererSandbox", (it) => {
  skipAllUnless(onLinux, withoutSeccomp)
  // Chromium's sandbox starts each renderer in a PID namespace of its own,
  // inside the user namespace its zygote made, so neither is the browser
  // process's, and every thread of it under its system call filter. Where
  // the system refuses those namespaces, as Docker's default seccomp profile
  // does to a container, the browser does not start. The GPU process's
  // sandbox and the network service's have tests of their own.
  it.effect("each renderer runs outside the browser process's user and PID namespaces, every thread under its filter", () =>
    Effect.gen(function*() {
      const fileSystem = yield* FileSystem.FileSystem
      const connection = yield* launch()
      yield* connection.send("Target.createTarget", { url: "about:blank" })
      const processes = yield* connection.send("SystemInfo.getProcessInfo", {}).pipe(
        Effect.map(({ processInfo }) => processInfo),
        Effect.filterOrFail((processInfo) => processInfo.some((info) => info.type === "renderer")),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 })
      )
      const browserProcess = processes.find((info) => info.type === "browser")
      assert.isDefined(browserProcess, JSON.stringify(processes))
      const namespaceOf = (processId: number, kind: string) => fileSystem.readLink(`/proc/${processId}/ns/${kind}`)
      for (const renderer of processes.filter((info) => info.type === "renderer")) {
        for (const kind of ["user", "pid"]) {
          assert.notStrictEqual(
            yield* namespaceOf(renderer.id, kind),
            yield* namespaceOf(browserProcess.id, kind),
            `renderer ${renderer.id} shares the browser process's ${kind} namespace`
          )
        }
        yield* filteredThreads(browserProcess.id, renderer.id)
      }
    }).pipe(Effect.scoped))
})
