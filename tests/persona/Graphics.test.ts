// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { BrowserContext } from "@xrio/driver"
import { Effect } from "effect"
import { implemented } from "./implemented.ts"
import { windowsGraphics } from "./Measured.ts"
import { graphicsSessionsFor, readSessions } from "./Sessions.ts"
import { scopes } from "./Site.ts"

type Graphics = BrowserContext.SessionSettings["persona"]["graphics"]

// The vendor names ANGLE gives WebGL and Dawn gives WebGPU, by PCI vendor id.
const vendorNames: Record<Graphics["gpu"]["vendorId"], { readonly webgl: string; readonly webgpu: string }> = {
  [0x10de]: { webgl: "NVIDIA", webgpu: "nvidia" },
  [0x1002]: { webgl: "AMD", webgpu: "amd" },
  [0x8086]: { webgl: "Intel", webgpu: "intel" },
  [0x4d4f4351]: { webgl: "Qualcomm", webgpu: "qualcomm" }
}

// The architecture Dawn's table of GPUs gives each fixture's device id.
const architectures: Readonly<Record<number, string>> = {
  [0x4688]: "gen-12lp",
  [0x5917]: "gen-9",
  [0x2860]: "lovelace",
  [0x36334330]: "adreno-7xx",
  [0x3ea5]: "gen-9"
}

/** What WebGL on Direct3D 11 reports for a GPU, as Chrome on Windows builds it. */
const windowsWebGl = (gpu: Graphics["gpu"]) => ({
  unmaskedVendor: `Google Inc. (${vendorNames[gpu.vendorId].webgl})`,
  unmaskedRenderer: `ANGLE (${vendorNames[gpu.vendorId].webgl}, ${gpu.description} (0x${
    gpu.deviceId.toString(16).toUpperCase().padStart(8, "0")
  }) Direct3D11 vs_5_0 ps_5_0, D3D11)`
})

// Chrome works around an NVIDIA driver bug by giving up one vertex uniform
// vector, and so four uniform components, in the limits each API has.
const nvidiaUniformLimits = (gpu: Graphics["gpu"], api: "webgl" | "webgl2") =>
  gpu.vendorId === 0x10de
    ? Object.fromEntries(
      Object.entries({
        MAX_VERTEX_UNIFORM_VECTORS: 4095,
        MAX_VERTEX_UNIFORM_COMPONENTS: 16380,
        MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS: 212988
      }).filter(([name]) => name in windowsGraphics[api].parameters)
    )
    : {}

/** Each multisampling format's counts on Direct3D 11: every power of two from `maxSamples` down, and 1. */
const sampleCountsFrom = (maxSamples: number) => {
  const counts = [] as Array<number>
  for (let count = maxSamples; count >= 1; count /= 2) counts.push(count)
  return { RGBA8: counts, RGBA16F: counts, DEPTH24_STENCIL8: counts, R8UI: [] }
}

// The WebGPU features that differ between adapters, which a Persona holds.
const optionalFeatures = new Set<string>([
  "timestamp-query",
  "shader-f16",
  "subgroups",
  "subgroup-size-control",
  "bgra8unorm-storage",
  "texture-formats-tier2"
])

/** The WebGPU limits on Direct3D 12; Qualcomm GPUs before Adreno 8xx bind less storage. */
const windowsLimits = (architecture: string) =>
  architecture === "adreno-6xx" || architecture === "adreno-7xx"
    ? { ...windowsGraphics.webgpu.limits, maxStorageBufferBindingSize: 268435456 }
    : windowsGraphics.webgpu.limits

layer(NodeServices.layer, { excludeTestServices: true })("Graphics", (it) => {
  const run = it.effect.skipIf(!implemented.has("graphics"))
  // WebGPU's adapter is a surface of its own, which also requires the rest of graphics.
  const runWebGpu = it.effect.skipIf(!implemented.has("graphics") || !implemented.has("graphicsWebGpu"))

  run("every scope's WebGL has no stray GL errors", () =>
    Effect.gen(function*() {
      const { results } = yield* readSessions(graphicsSessionsFor)
      for (const { session, report } of results) {
        for (const scope of scopes) {
          for (const api of ["webgl", "webgl2"] as const) {
            assert.deepStrictEqual(report[scope].graphics[api]?.errors, {
              creation: 0,
              queries: 0,
              drawing: 0
            }, `${session.persona.id} ${scope} ${api}`)
          }
        }
      }
    }).pipe(Effect.scoped))

  run("every scope's WebGL reports its own Session's GPU", () =>
    Effect.gen(function*() {
      const { results } = yield* readSessions(graphicsSessionsFor)
      for (const { session, report } of results) {
        const { graphics, operatingSystem } = session.persona
        for (const scope of scopes) {
          const where = `${session.persona.id} ${scope}`
          const { webgl, webgl2 } = report[scope].graphics
          assert.strictEqual(webgl2?.parameters["MAX_SAMPLES"], graphics.webgl.maxSamples, where)
          // Xrio does not present macOS's own graphics yet, so a Mac Session
          // is checked only for the value the Persona holds.
          if (operatingSystem.name !== "windows") continue
          for (const [api, context] of [["webgl", webgl], ["webgl2", webgl2]] as const) {
            assert.deepInclude(context, windowsWebGl(graphics.gpu), `${where} ${api}`)
            assert.deepInclude(context?.parameters, nvidiaUniformLimits(graphics.gpu, api), `${where} ${api}`)
          }
          assert.deepStrictEqual(webgl2?.sampleCounts, sampleCountsFrom(graphics.webgl.maxSamples), where)
        }
      }
    }).pipe(Effect.scoped))

  run(
    "a Windows Session's WebGL is Chrome's on Direct3D 11 in all the GPU does not change",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readSessions(graphicsSessionsFor)
        for (const { session, report } of results) {
          const { graphics, operatingSystem } = session.persona
          if (operatingSystem.name !== "windows") continue
          for (const scope of scopes) {
            for (const api of ["webgl", "webgl2"] as const) {
              const where = `${session.persona.id} ${scope} ${api}`
              const context = report[scope].graphics[api]
              assert.deepStrictEqual(context?.parameters, {
                ...windowsGraphics[api].parameters,
                ...nvidiaUniformLimits(graphics.gpu, api),
                ...(api === "webgl2" ? { MAX_SAMPLES: graphics.webgl.maxSamples } : {})
              }, where)
              assert.deepStrictEqual(context?.extensions, windowsGraphics[api].extensions, where)
              // A page can enable exactly the extensions offered, and none Chrome offers elsewhere.
              assert.deepStrictEqual(
                context?.enabledExtensions.toSorted(),
                windowsGraphics[api].extensions.toSorted(),
                where
              )
              assert.deepStrictEqual(context?.extensionParameters, windowsGraphics[api].extensionParameters, where)
              // Chrome on Windows translates shaders to HLSL for Direct3D, and
              // on the GPU measured, exactly as it did there, compiled or cached.
              const translated = context?.translatedVertexShader ?? ""
              assert.match(translated, /^\/\/ INITIAL HLSL BEGIN\n[^]*\n\/\/ INITIAL HLSL END\n/, where)
              if (graphics.gpu.vendorId === 0x8086 && graphics.gpu.deviceId === 0x4688) {
                assert.include(Object.values(windowsGraphics.translatedVertexShader), translated, where)
              }
              assert.deepStrictEqual(context?.precision, windowsGraphics.precision, where)
            }
          }
        }
      }).pipe(Effect.scoped)
  )

  // navigator.gpu answers these without an adapter, so they do not wait for
  // the adapter's surface.
  run(
    "a Windows Session's WebGPU canvas format and WGSL features are Chrome's on Windows",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readSessions(graphicsSessionsFor)
        for (const { session, report } of results) {
          if (session.persona.operatingSystem.name !== "windows") continue
          for (const scope of scopes) {
            const where = `${session.persona.id} ${scope}`
            const webgpu = report[scope].graphics.webgpu
            assert.strictEqual(webgpu?.preferredCanvasFormat, windowsGraphics.webgpu.preferredCanvasFormat, where)
            assert.deepStrictEqual(
              webgpu?.wgslLanguageFeatures,
              windowsGraphics.webgpu.wgslLanguageFeatures.toSorted(),
              where
            )
          }
        }
      }).pipe(Effect.scoped)
  )

  runWebGpu("every scope's WebGPU adapter is its own Session's GPU, or none", () =>
    Effect.gen(function*() {
      const { results } = yield* readSessions(graphicsSessionsFor)
      for (const { session, report } of results) {
        const { graphics, operatingSystem } = session.persona
        const windows = operatingSystem.name === "windows"
        for (const scope of scopes) {
          const where = `${session.persona.id} ${scope}`
          const webgpu = report[scope].graphics.webgpu
          // Chrome gives every power preference the same adapter.
          for (const preference of ["default", "lowPower", "highPerformance"] as const) {
            const adapter = webgpu?.adapters[preference]
            const at = `${where} ${preference}`
            if (graphics.webgpu === null) {
              assert.isNull(adapter, at)
              continue
            }
            const architecture = architectures[graphics.gpu.deviceId] ?? ""
            assert.deepStrictEqual(adapter?.info, {
              vendor: vendorNames[graphics.gpu.vendorId].webgpu,
              architecture,
              device: "",
              description: "",
              subgroupMinSize: graphics.webgpu.subgroupMinSize,
              subgroupMaxSize: graphics.webgpu.subgroupMaxSize,
              isFallbackAdapter: false
            }, at)
            if (windows) {
              assert.deepStrictEqual(
                adapter?.features,
                [...windowsGraphics.webgpu.features, ...graphics.webgpu.optionalFeatures].toSorted(),
                at
              )
              assert.deepStrictEqual(adapter?.limits, windowsLimits(architecture), at)
            } else {
              // A Mac Session is checked only for which of the optional features it has.
              assert.deepStrictEqual(
                adapter?.features.filter((feature) => optionalFeatures.has(feature)),
                graphics.webgpu.optionalFeatures.toSorted(),
                at
              )
            }
          }
        }
      }
    }).pipe(Effect.scoped))
})
