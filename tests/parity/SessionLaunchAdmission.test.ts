// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser, BrowserContext, type Connection, Page } from "@xrio-ai/driver"
import { Effect, Schema } from "effect"
import { windowsSession } from "../persona/Sessions.ts"
import { serve } from "../persona/Site.ts"
import { evaluate, makeWindowsSession } from "./GraphicsPages.ts"
import { launch } from "./Launch.ts"
import { personasHere, skipAllUnless, withoutPersonas } from "./Skips.ts"

// Launch controls that would change a value a Session's Persona sets, or
// remove an API a page reads one through, are refused before allocation.
// Each refusal comes with what shows the control takes effect: a page of an
// ordinary context reads the API differently with it than without, or the
// browser reports a GPU feature differently, or, where only a Session's own
// values show the control, a Session reads the Persona's value without it.
// Launch controls a Session's own values override are accepted, and the
// Session reads its Persona's values while ordinary contexts read the launch's.

/** Switches and features a launch adds to the driver's, and the driver's switches it leaves out. */
interface Controls {
  readonly switches?: ReadonlyArray<string>
  readonly disabledFeatures?: ReadonlyArray<string>
  readonly enabledFeatures?: ReadonlyArray<string>
  readonly droppedDriverSwitches?: ReadonlyArray<string>
}

const launchWith = (controls: Controls) =>
  launch(
    controls.switches ?? [],
    undefined,
    {},
    {
      ...Browser.requestSettings,
      disabledFeatures: [...Browser.requestSettings.disabledFeatures, ...(controls.disabledFeatures ?? [])],
      enabledFeatures: [...Browser.requestSettings.enabledFeatures, ...(controls.enabledFeatures ?? [])]
    },
    undefined,
    undefined,
    undefined,
    controls.droppedDriverSwitches ?? []
  )

// The driver names WebGL on SwiftShader on Linux, where headless Chrome turns
// the GPU off without a GL switch, and its switch comes after a launch's
// own, which it would override. A launch that names its own GL implementation,
// ANGLE backend or GPU leaves it out, as one started without the driver has
// only the switches it names.
const ownGl = { droppedDriverSwitches: ["--use-angle=swiftshader-webgl"] }

const read = (page: Page.Page, expression: string) => evaluate(page, expression, Schema.Unknown)

/** Opens a page of the probe site in `context`, on `host`, which is 127.0.0.1 unless named. */
const openSitePage = Effect.fn("SessionLaunchAdmission.openSitePage")(function*(
  context: BrowserContext.BrowserContext,
  host: string = "127.0.0.1"
) {
  const site = yield* serve()
  const url = new URL("/plain", site.url)
  url.hostname = host
  const page = yield* Page.open(context)
  yield* Page.navigate(page, url.href, { maxWait: "15 seconds" })
  return page
})

const hover = `matchMedia("(hover: hover)").matches`
const webgl = `Boolean(document.createElement("canvas").getContext("webgl"))`
const webGlOnWebGpu = `typeof WebGL2RenderingContextWebGPU`
const adapter = `navigator.gpu.requestAdapter().then((adapter) => adapter !== null)`
const developerFeatures = `"driver" in GPUAdapterInfo.prototype`
// Whether a same-origin frame's unload listener runs as the frame goes.
const unloadRuns = `(async () => {
  localStorage.setItem("unload", "no")
  const frame = document.body.appendChild(document.createElement("iframe"))
  await new Promise((resolve) => { frame.onload = resolve; frame.src = "/plain?frame" })
  frame.contentWindow.addEventListener("unload", () => localStorage.setItem("unload", "yes"))
  frame.remove()
  return localStorage.getItem("unload")
})()`
// Whether one text is wider in bold Georgia than in regular.
const georgiaBold = `(() => {
  const context = document.createElement("canvas").getContext("2d")
  const [regular, bold] = ["400", "700"].map((weight) => {
    context.font = weight + " 40px Georgia"
    return context.measureText("Hamburgefonstiv 0123").width
  })
  return bold > regular
})()`
const unsafeWebGpu = ["--enable-unsafe-webgpu"]

/**
 * What shows a refused control takes effect. With `ordinary`, a page of an
 * ordinary context reads `expression` as `withControl` in the control's launch
 * and as `without` in a launch with only `baseline` added; `host` names the
 * page's host. With `gpu`, the browser reports `feature`'s status as
 * `withControl` and `without`. With `session`, for a control only a Session's
 * own values show, a Session reads `expression` as `persona` in a launch
 * without the control.
 */
type Check =
  | {
    readonly where: "ordinary"
    readonly expression: string
    readonly withControl: unknown
    readonly without: unknown
    readonly baseline?: Controls
    readonly host?: string
  }
  | { readonly where: "gpu"; readonly feature: string; readonly withControl: string; readonly without: string }
  | { readonly where: "session"; readonly expression: string; readonly persona: unknown }

const refusals: ReadonlyArray<
  { readonly name: string; readonly controls: Controls; readonly reason: string; readonly check: Check }
> = [
  {
    name: "the launch's Blink settings",
    controls: { switches: ["--blink-settings=primaryHoverType=1,availableHoverTypes=1"] },
    reason: "persona: the launch's Blink settings replace the Persona's page settings",
    check: { where: "ordinary", expression: hover, withControl: false, without: true }
  },
  {
    name: "Blink settings from a field trial's parameters",
    controls: {
      switches: [
        "--force-fieldtrials=DisallowFetchForDocWrittenScriptsInMainFrame/Group",
        "--force-fieldtrial-params=DisallowFetchForDocWrittenScriptsInMainFrame.Group:primaryHoverType/1/availableHoverTypes/1"
      ]
    },
    reason: "persona: the launch's Blink settings replace the Persona's page settings",
    check: { where: "ordinary", expression: hover, withControl: false, without: true }
  },
  {
    name: "forced high contrast",
    controls: { switches: ["--force-high-contrast"] },
    reason: "systemColors: the launch forces high contrast colors",
    check: {
      where: "ordinary",
      expression: `matchMedia("(forced-colors: active)").matches`,
      withControl: true,
      without: false
    }
  },
  ...[
    { name: "another ANGLE backend", controls: { ...ownGl, switches: ["--use-angle=gl"] } },
    { name: "another GL implementation", controls: { ...ownGl, switches: ["--use-gl=angle"] } },
    { name: "a hardware GPU", controls: { ...ownGl, switches: ["--enable-gpu"] } },
    { name: "no software rasterizer", controls: { switches: ["--disable-software-rasterizer"] } }
  ].map(({ name, controls }) => ({
    name: `${name}, which leaves no WebGL here`,
    controls,
    reason: "graphics: the Persona's graphics require WebGL on SwiftShader",
    check: { where: "ordinary", expression: webgl, withControl: false, without: true } as const
  })),
  {
    name: "implicit WebGL antialiasing",
    controls: { switches: ["--webgl-antialiasing-mode=implicit"] },
    reason: "graphics: the launch's WebGL antialiasing mode leaves no WebGL",
    check: { where: "ordinary", expression: webgl, withControl: false, without: true }
  },
  {
    name: "draft WebGL extensions",
    controls: { switches: ["--enable-webgl-draft-extensions"] },
    reason: "graphics: the launch adds this machine's draft WebGL extensions",
    check: {
      where: "ordinary",
      expression: `document.createElement("canvas").getContext("webgl2").getSupportedExtensions()
        .includes("WEBGL_draw_instanced_base_vertex_base_instance")`,
      withControl: true,
      without: false
    }
  },
  {
    name: "Blink's WebGL over WebGPU",
    controls: { switches: ["--enable-blink-features=WebGLOnWebGPU"] },
    reason: "graphics: the launch draws WebGL over WebGPU",
    check: { where: "ordinary", expression: webGlOnWebGpu, withControl: "function", without: "undefined" }
  },
  {
    name: "the WebGL over WebGPU feature",
    controls: { enabledFeatures: ["WebGLOnWebGPU"] },
    reason: "graphics: the launch draws WebGL over WebGPU",
    check: { where: "ordinary", expression: webGlOnWebGpu, withControl: "function", without: "undefined" }
  },
  {
    name: "no WebGPU service",
    controls: { disabledFeatures: ["WebGPUService"] },
    reason: "graphics/webgpu: the launch disables WebGPU required by the Persona",
    check: { where: "gpu", feature: "webgpu", withControl: "disabled_off", without: "unavailable_software" }
  },
  {
    name: "a forced WebGPU power preference",
    controls: { switches: [...unsafeWebGpu, "--use-webgpu-power-preference=force-high-performance"] },
    reason: "graphics/webgpu: the launch's power preference leaves no adapter",
    check: {
      where: "ordinary",
      expression: adapter,
      withControl: false,
      without: true,
      baseline: { switches: unsafeWebGpu }
    }
  },
  {
    name: "WebGPU's compatibility mode",
    controls: { switches: [...unsafeWebGpu, "--force-webgpu-compat"] },
    reason: "graphics/webgpu: the launch limits devices to WebGPU's compatibility mode",
    check: {
      where: "ordinary",
      expression: `navigator.gpu.requestAdapter().then((adapter) => adapter.requestDevice())
        .then((device) => device.limits.maxColorAttachments)`,
      withControl: 4,
      without: 8,
      baseline: { switches: unsafeWebGpu }
    }
  },
  {
    name: "WebGPU's developer features",
    controls: { switches: ["--enable-webgpu-developer-features"] },
    reason: "graphics/webgpu: the launch's WebGPU developer features describe an adapter the Persona does not",
    check: { where: "ordinary", expression: developerFeatures, withControl: true, without: false }
  },
  {
    name: "Blink's WebGPU developer features",
    controls: { switches: ["--enable-blink-features=WebGPUDeveloperFeatures"] },
    reason: "graphics/webgpu: the launch's WebGPU developer features describe an adapter the Persona does not",
    check: { where: "ordinary", expression: developerFeatures, withControl: true, without: false }
  },
  {
    name: "the unload deprecation's opt-out",
    controls: { enabledFeatures: ["DeprecateUnloadOptOut"] },
    reason:
      "fieldTrials: the unload bucket and rollout percent require the native unload deprecation, which the launch settings turn off",
    check: { where: "ordinary", expression: unloadRuns, withControl: "yes", without: "no" }
  },
  {
    name: "Blink's unload deprecation opt-out",
    controls: { switches: ["--enable-blink-features=DeprecateUnloadOptOut"] },
    reason:
      "fieldTrials: the unload bucket and rollout percent require the native unload deprecation, which the launch settings turn off",
    check: { where: "ordinary", expression: unloadRuns, withControl: "yes", without: "no" }
  },
  {
    // With Chrome's rollout at 0%, only the allowlist's hosts deny unload; one
    // without hosts makes every host deny it, whatever a Persona's bucket.
    name: "an unload allowlist without hosts",
    controls: { enabledFeatures: ["DeprecateUnload:rollout_percent/0", "DeprecateUnloadByAllowList"] },
    reason:
      "fieldTrials: the unload bucket and rollout percent require the native unload deprecation, which the launch settings turn off",
    check: {
      where: "ordinary",
      expression: `document.featurePolicy.allowsFeature("unload")`,
      withControl: false,
      without: true,
      baseline: { enabledFeatures: ["DeprecateUnload:rollout_percent/0"] },
      host: "localhost"
    }
  },
  {
    name: "no font data service",
    controls: { disabledFeatures: ["FontDataServiceLinux"] },
    reason: "fonts: the launch turns off the font data service the Persona's fonts are drawn from",
    check: { where: "session", expression: georgiaBold, persona: true }
  }
]

/** Reads `expression` in a page of a new ordinary context of `connection`. */
const readOrdinary = Effect.fn("SessionLaunchAdmission.readOrdinary")(function*(
  connection: Connection.Connection,
  expression: string,
  host?: string
) {
  return yield* read(yield* openSitePage(yield* BrowserContext.make(connection), host), expression)
}, Effect.scoped)

/** The status the browser reports for a GPU feature, once a page has drawn WebGL. */
const readGpuStatus = Effect.fn("SessionLaunchAdmission.readGpuStatus")(function*(
  connection: Connection.Connection,
  feature: string
) {
  yield* readOrdinary(connection, webgl)
  const { gpu } = yield* connection.send("SystemInfo.getInfo", {})
  return gpu.featureStatus?.[feature]
})

layer(NodeServices.layer, { excludeTestServices: true })("Session launch admission", (it) => {
  skipAllUnless(personasHere, withoutPersonas)
  for (const { name, controls, reason, check } of refusals) {
    it.effect(`refuses a Persona under ${name}, which takes effect`, () =>
      Effect.gen(function*() {
        const without = yield* launchWith(check.where === "ordinary" ? check.baseline ?? {} : {})
        const connection = yield* launchWith(controls)
        switch (check.where) {
          case "ordinary":
            assert.deepStrictEqual(yield* readOrdinary(without, check.expression, check.host), check.without)
            assert.deepStrictEqual(yield* readOrdinary(connection, check.expression, check.host), check.withControl)
            break
          case "gpu":
            assert.strictEqual(yield* readGpuStatus(without, check.feature), check.without)
            assert.strictEqual(yield* readGpuStatus(connection, check.feature), check.withControl)
            break
          case "session": {
            const page = yield* openSitePage(yield* makeWindowsSession(without))
            assert.deepStrictEqual(yield* read(page, check.expression), check.persona)
          }
        }
        const { product } = yield* connection.send("Browser.getVersion", {})
        const before = yield* connection.send("Target.getBrowserContexts", {})
        const error = yield* connection.send("Xrio.createSessionContext", {
          persona: windowsSession(product.slice(product.indexOf("/") + 1)).persona
        }).pipe(Effect.flip)
        assert.strictEqual(error.message, reason)
        assert.deepStrictEqual(yield* connection.send("Target.getBrowserContexts", {}), before)
      }).pipe(Effect.scoped))
  }

  for (
    const { name, controls, expression, ordinary, persona } of [
      {
        name: "forced dark mode",
        controls: { switches: ["--force-dark-mode"] },
        expression: `matchMedia("(prefers-color-scheme: dark)").matches`,
        ordinary: true,
        persona: false
      },
      {
        name: "forced reduced motion",
        controls: { switches: ["--force-prefers-reduced-motion"] },
        expression: `matchMedia("(prefers-reduced-motion: reduce)").matches`,
        ordinary: true,
        persona: false
      },
      {
        name: "another device scale factor",
        controls: { switches: ["--force-device-scale-factor=2"] },
        expression: "devicePixelRatio",
        ordinary: 2,
        persona: 1
      },
      {
        name: "other accepted languages",
        controls: { switches: ["--accept-lang=fr-FR,fr"] },
        expression: "navigator.language",
        ordinary: "fr-FR",
        persona: "de-DE"
      },
      {
        name: "unsafe WebGPU",
        controls: { switches: unsafeWebGpu },
        expression: `navigator.gpu.requestAdapter().then((adapter) => adapter?.info.vendor ?? null)`,
        ordinary: "google",
        persona: "intel"
      },
      {
        name: "SwiftShader named for ANGLE",
        controls: { ...ownGl, switches: ["--use-gl=angle", "--use-angle=swiftshader"] },
        expression: webgl,
        ordinary: true,
        persona: true
      },
      {
        name: "Blink settings without entries",
        controls: { switches: ["--blink-settings=,"] },
        expression: hover,
        ordinary: true,
        persona: true
      }
    ]
  ) {
    it.effect(`accepts a Persona under ${name}, whose values the Session keeps`, () =>
      Effect.gen(function*() {
        const connection = yield* launchWith(controls)
        assert.deepStrictEqual(yield* readOrdinary(connection, expression), ordinary)
        const page = yield* openSitePage(yield* makeWindowsSession(connection))
        assert.deepStrictEqual(yield* read(page, expression), persona)
      }).pipe(Effect.scoped))
  }
})
