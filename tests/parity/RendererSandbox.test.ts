// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Seccomp } from "@xrio-dev/driver"
import { Effect, FileSystem, Schedule } from "effect"
import { launch } from "./Launch.ts"

layer(NodeServices.layer, { excludeTestServices: true })("RendererSandbox", (it) => {
  // Chromium's sandbox puts each renderer in a user namespace and a PID
  // namespace of its own, and every thread of it under its system call
  // filter. Where the system refuses those namespaces, as Docker's default
  // seccomp profile does to a container, the browser does not start: so a
  // renderer that runs, in its namespaces and under its filter, shows the
  // whole sandbox started.
  it.effect("each renderer runs in namespaces of its own with every thread under its system call filter", () =>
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
      const browserSeccomp = yield* Seccomp.ofProcess(browserProcess.id)
      const namespaceOf = (processId: number, kind: string) => fileSystem.readLink(`/proc/${processId}/ns/${kind}`)
      for (const renderer of processes.filter((info) => info.type === "renderer")) {
        for (const kind of ["user", "pid"]) {
          assert.notStrictEqual(
            yield* namespaceOf(renderer.id, kind),
            yield* namespaceOf(browserProcess.id, kind),
            `renderer ${renderer.id} shares the browser process's ${kind} namespace`
          )
        }
        const threads = yield* Seccomp.threads(renderer.id)
        assert.isNotEmpty(threads)
        assert.deepStrictEqual(
          threads.filter((thread) => Seccomp.filtered(browserSeccomp, thread) !== true),
          [],
          `every thread of renderer ${renderer.id} has more filters than the browser process's`
        )
      }
    }).pipe(Effect.scoped))
})
