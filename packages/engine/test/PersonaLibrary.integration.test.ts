// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext } from "@xrio-dev/driver"
import { Effect } from "effect"
import { complete } from "../src/PersonaLibrary.ts"
import { host, presentsPersonasOn } from "../src/SessionPool.ts"
import { pinnedLibrary } from "./Library.ts"

// The browser to test, usually a build of Xrio Browser.
const executablePath = process.env["XRIO_BROWSER_PATH"]

// The memory buckets Chrome reports on desktops, and the largest at most `memory`.
const buckets = [2, 4, 8, 16, 32] as const
const bucketAtMost = (memory: number) => buckets.findLast((bucket) => bucket <= memory) ?? buckets[0]

layer(NodeServices.layer, { excludeTestServices: true })("the Persona library in the browser", (it) => {
  it.effect.skipIf(executablePath === undefined)(
    "Xrio Browser admits every device of the library, completed for a Session in English and in Japanese",
    (test) =>
      Effect.gen(function*() {
        // Where the Engine presents the machine, its Sessions carry no Persona,
        // and Xrio Browser refuses one by name.
        if (!presentsPersonasOn(process.platform)) {
          test.skip("the Engine presents this machine, so its Sessions carry no Persona")
        }
        const { entries } = yield* pinnedLibrary
        const { connection } = yield* Browser.launch({
          executablePath: executablePath ?? "",
          headless: true,
          screen: { width: 1920, height: 1080 },
          webRtcPolicy: "disable_non_proxied_udp",
          environment: Browser.environmentFrom(process.env)
        })
        for (const { device } of entries) {
          for (const language of ["en-US", "ja-JP"]) {
            const persona = complete(device, language, "light", { unloadBucket: 0, unloadRolloutPercent: 80 })
            assert.isDefined(persona)
            // The browser refuses more threads or memory than the host has,
            // which says nothing of the device: the Engine draws only devices
            // the host can back.
            // A reported memory goes with the device's own bucket, so it goes
            // too where the host's is smaller.
            const { physicalMemory, ...hardware } = persona.hardware
            const memory = hardware.deviceMemory === null
              ? null
              : bucketAtMost(Math.min(hardware.deviceMemory, host.memory))
            const capped = {
              ...persona,
              hardware: {
                ...hardware,
                concurrency: Math.min(hardware.concurrency, host.threads),
                deviceMemory: memory,
                ...(physicalMemory === undefined || memory !== hardware.deviceMemory ? {} : { physicalMemory })
              }
            }
            const created = yield* BrowserContext.make(connection, { session: { persona: capped } }).pipe(
              Effect.map((context) => context.id),
              Effect.catchTag("CdpProtocolError", (error) =>
                // Another Chrome does not know the command, and presents no Persona.
                error.message.includes("wasn't found") ? Effect.succeed(undefined) : Effect.fail(error))
            )
            if (created === undefined) return
            const { browserContextIds } = yield* connection.send("Target.getBrowserContexts", {})
            assert.include(browserContextIds, created, `${device.id} in ${language}`)
          }
        }
      }).pipe(Effect.scoped)
  )
})
