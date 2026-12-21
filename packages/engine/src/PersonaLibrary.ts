// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem, Path, Schema, Struct } from "effect"
import { Persona, PersonaDisplay, PersonaFonts, PersonaPreferences } from "xrio-contract"
import { gpuDeviceSets } from "./generated/gpuArchitectures.ts"
import { packFamilies, windows10Families, windows11Families } from "./WindowsFonts.ts"
import { windowsLanguage } from "./WindowsLanguages.ts"

/**
 * A device in the library: a Persona without what a Session adds to it, which
 * is its Chrome installation's field-trial groups, the color scheme its user
 * picked and, for a Windows device, the font packs and voices of the language
 * its Windows is installed in. A Linux device gets no font pack, no voice and
 * the light scheme, and holds its desktop (`linuxDesktop`). It states its
 * screen's label and whether it is built in, which a Persona may leave out.
 */
export const Device = Persona.mapFields(Struct.omit(["speech", "fieldTrials"])).mapFields((fields) => ({
  ...fields,
  display: PersonaDisplay.check(
    Schema.makeFilter((display) =>
      display.label !== undefined && display.isInternal !== undefined
        ? undefined
        : "a library device states its screen's label and whether it is built in"
    )
  ),
  fonts: PersonaFonts.mapFields(Struct.omit(["packs"])),
  preferences: PersonaPreferences.mapFields(Struct.omit(["colorScheme"]))
}))
export type Device = typeof Device.Type

const onLinux = (device: Device) => device.operatingSystem.name === "linux"

/**
 * A library device completed into a Session's Persona: with what its Windows
 * installs in the Session's first language, its font pack and voices
 * (`WindowsLanguages.ts`), the color scheme its user picked, and its Chrome
 * installation's field-trial groups. A Linux device gets no font pack and no
 * voice: its fonts are its desktop's set alone, and Chrome on Linux reaches
 * no voice of the device's. Its user keeps the light color scheme, as its
 * desktop's selection colors are its theme's light ones, the only ones
 * measured. Undefined for a string that is not a language tag.
 */
export const complete = (
  device: Device,
  language: string,
  colorScheme: Persona["preferences"]["colorScheme"],
  fieldTrials: Persona["fieldTrials"]
): Persona | undefined => {
  // Not a language tag, whatever the operating system.
  const windows = windowsLanguage(language)
  if (windows === undefined) return undefined
  if (onLinux(device)) {
    return {
      ...device,
      preferences: { ...device.preferences, colorScheme: "light" },
      fonts: { packs: [], extraFamilies: device.fonts.extraFamilies },
      speech: { voices: [] },
      fieldTrials
    }
  }
  return {
    ...device,
    preferences: { ...device.preferences, colorScheme },
    fonts: { packs: windows.pack === undefined ? [] : [windows.pack], extraFamilies: device.fonts.extraFamilies },
    speech: { voices: windows.voices },
    fieldTrials
  }
}

/**
 * The parts of a device a source can vouch for. `display.identity` is the
 * screen's label and whether it is built in, which name a monitor or panel
 * that the rest of the display does not.
 */
export const devicePartNames = [
  "operatingSystem",
  "hardware",
  "display",
  "display.identity",
  "input",
  "window",
  "preferences",
  "fonts",
  "graphics.gpu",
  "graphics.webgl",
  "graphics.webgpu",
  "audio",
  "mediaDevices",
  "media",
  "linuxDesktop"
] as const
const DevicePart = Schema.Literals(devicePartNames)

const covers = Schema.NonEmptyArray(DevicePart).check(Schema.isUnique())
const Text = Schema.String.check(Schema.isPattern(/^\S(?:.{0,498}\S)?$/))

/**
 * Where the values of some parts of a device come from: a public document,
 * such as a manufacturer's specification or Chromium's source; a capture on a
 * real device; or judgment, with its reason.
 */
const Source = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("documented"),
    covers,
    reference: Schema.String.check(Schema.isPattern(/^https:\/\/\S{1,500}$/))
  }),
  Schema.Struct({ kind: Schema.Literal("measured"), covers, capture: Text }),
  Schema.Struct({ kind: Schema.Literal("judged"), covers, reason: Text })
])

/** Rules that only hold for most real devices; an entry may break one, with its reason. */
const plausibilityRuleNames = [
  "gpuModel",
  "webgpuSupport",
  "threads",
  "memory",
  "av1Decoder",
  "hevcDecoder",
  "panel",
  "windowInWorkArea",
  "windowsScreen"
] as const

/**
 * Rules no entry may break: what Chrome guarantees on the device's operating
 * system, so that no real device breaks them; on Linux, what the browser
 * presents of a Linux window; and what no capture of Chrome on Linux has
 * shown yet, which real devices may have.
 */
const hardRuleNames = [
  "operatingSystem",
  "windowsRelease",
  "gpuDeviceId",
  "gpuArchitecture",
  "gpuDescription",
  "gpuArm",
  "webgpuFeatures",
  "webgpuArchitecture",
  "windowsWebgpu",
  "colorDepth",
  "highDynamicRange",
  "taskbar",
  "silentAudio",
  "decoderProfiles",
  "decoderResolutions",
  "h264Decoder",
  "extraFamilies",
  "linuxDesktop",
  "linuxArchitecture",
  "linuxWorkArea",
  "linuxWindow",
  "linuxScreen",
  "linuxWebgpu",
  "linuxMedia",
  "linuxAudio",
  "linuxFonts"
] as const
export type RuleName = typeof hardRuleNames[number] | typeof plausibilityRuleNames[number]

// The rules that hold on one operating system only, which `check` applies to
// its devices alone. `webgpuSupport` rests on Web3D Survey's shares for
// Windows, through Dawn's Direct3D 12 backend, which say nothing of Chrome on Linux.
const windowsOnly: ReadonlySet<RuleName> = new Set([
  "windowsRelease",
  "gpuArm",
  "taskbar",
  "h264Decoder",
  "extraFamilies",
  "webgpuSupport",
  "windowsWebgpu",
  "windowsScreen"
])
const linuxOnly: ReadonlySet<RuleName> = new Set([
  "linuxArchitecture",
  "linuxWorkArea",
  "linuxWindow",
  "linuxScreen",
  "linuxWebgpu",
  "linuxMedia",
  "linuxAudio",
  "linuxFonts"
])
const appliesTo = (rule: RuleName, device: Device) => !(onLinux(device) ? windowsOnly : linuxOnly).has(rule)

/** One entry of the library: a device, how often Sessions draw it, and where its values come from. */
export const Entry = Schema.Struct({
  device: Device,
  /** How often Sessions draw the device, relative to the other entries' weights. */
  weight: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
  /** The kind of product the device is, such as "14-inch business laptop, Core i5-1135G7, 16 GB". */
  model: Text,
  /**
   * Why the whole configuration is common, and the evidence: that its GPU,
   * threads, memory and screen go together on many real devices, so that
   * telling it apart also flags many real users.
   */
  commonness: Text,
  /** Where the device's values come from; `load` requires a source for every part of it. */
  sources: Schema.NonEmptyArray(Source),
  /** The plausibility rules the device breaks, each with its reason. */
  exemptions: Schema.optionalKey(
    Schema.Array(Schema.Struct({ rule: Schema.Literals(plausibilityRuleNames), reason: Text }))
  )
})
export type Entry = typeof Entry.Type

/** A rule an entry's device breaks, and how. */
export interface Breach {
  readonly rule: RuleName
  readonly message: string
}

const qualcomm = 0x4d4f4351

/** What each vendor's driver names its GPUs with on Windows, such as "Intel(R) Iris(R) Xe Graphics" or "Radeon RX 580 Series". */
const windowsVendorNames: ReadonlyMap<number, RegExp> = new Map([
  [0x10de, /^NVIDIA /],
  [0x1002, /^(?:AMD |Radeon)/],
  [0x8086, /^Intel\(R\) /],
  [qualcomm, /^Qualcomm\(R\) Adreno\(TM\) /]
])

/**
 * What each vendor's OpenGL driver names its GPUs with on Linux, as the
 * renderer string: NVIDIA's, such as "NVIDIA GeForce RTX 3060/PCIe/SSE2";
 * Mesa's for AMD, such as "AMD Radeon Graphics (radeonsi renoir ACO)"; and
 * Mesa's for Intel, such as "Mesa Intel(R) UHD Graphics 620 (KBL GT2)".
 */
const linuxVendorNames: ReadonlyMap<number, RegExp> = new Map([
  [0x10de, /^NVIDIA .+\/PCIe\/SSE2$/],
  [0x1002, /^AMD .+ \(radeonsi /],
  [0x8086, /^Mesa Intel\(R\) /]
])

/**
 * The Client Hints platform version's major part: 1 to 10 on Windows 10, 13
 * and up on Windows 11
 * (https://learn.microsoft.com/en-us/microsoft-edge/web-platform/how-to-detect-win11).
 */
const windowsMajor = (device: Device) => Number(device.operatingSystem.platformVersion.split(".")[0])
const onWindows11 = (device: Device) => windowsMajor(device) >= 13

/**
 * The architecture WebGPU's adapter info reports for a GPU, such as
 * "gen-12lp", by Dawn's table, or undefined for a GPU the table does not know.
 */
export const gpuArchitecture = (vendorId: number, deviceId: number): string | undefined => {
  for (const set of gpuDeviceSets) {
    if (set.vendorId !== vendorId) continue
    const id = set.mask === undefined ? deviceId : (deviceId & set.mask) >>> 0
    const found = set.architectures.find(([, ids]) => ids.includes(id))
    if (found !== undefined) return found[0]
  }
  return undefined
}

/** Windows' own font families and its packs', by lower-case name, as CSS matches them. */
const windowsOwnFamilies = (release: ReadonlyArray<string>) =>
  new Set([...release, ...packFamilies].map((family) => family.toLowerCase()))
const windows10Own = windowsOwnFamilies(windows10Families)
const windows11Own = windowsOwnFamilies(windows11Families)

/**
 * Physical panel sizes in landscape, from common laptops and monitors, and
 * the display scales each desktop offers. Chrome on Windows reports the
 * panel's size divided by its scale, rounded up: the enclosing rectangle of
 * `ScaleToEnclosingRect` in `ui/display/win/screen_win.cc`. Chrome on Linux
 * reports it divided by its scale, which the desktop keeps whole.
 */
const panels: ReadonlyArray<readonly [number, number]> = [
  [1280, 800],
  [1280, 1024],
  [1366, 768],
  [1440, 900],
  [1600, 900],
  [1680, 1050],
  [1920, 1080],
  [1920, 1200],
  [2256, 1504],
  [2560, 1080],
  [2560, 1440],
  [2560, 1600],
  [2880, 1800],
  [2880, 1920],
  [3000, 2000],
  [3440, 1440],
  [3840, 2160],
  [3840, 2400]
]
const windowsScales = new Set([1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 3, 3.5])
// Under Wayland, GNOME offers the whole scales and the quarters between, but
// a quarter only where the panel's logical size stays whole: it moves one
// that does not to the nearest scale that does (`meta-monitor.c`'s
// `get_closest_scale_factor_for_resolution` in mutter), and Chrome then
// reports the panel's size over the logical one. So a quarter is common only
// on a panel it divides, as 125% divides the measured 1920x1080 panel. Under
// X11, GNOME and Cinnamon scale in whole steps unless fractional scaling is
// turned on, and 1 and 2 are the common ones.
const waylandScales = new Set([1, 1.25, 1.5, 1.75, 2])
const x11Scales = new Set([1, 2])
// The scales at which the browser presents Chrome's restored window under X11;
// a maximized one it presents at 1 only, which was measured.
const presentedX11Scales = new Set([1, 2])

// GNOME and Cinnamon offer no scale that leaves the panel a logical area
// under 800x480 (mutter's `MINIMUM_LOGICAL_AREA`, in `meta-monitor.c`).
const smallestLogicalArea = 800 * 480

// Intel's architectures before Gen 12, to which Chrome on Linux gives no
// WebGPU adapter, and NVIDIA's that no modern driver supports: their last
// drivers are the 390 and 470 legacy branches, and no branch since 495
// supports them.
const intelBeforeGen12 = new Set(["gen-7", "gen-8", "gen-9", "gen-11"])
const nvidiaLegacy = new Set(["fermi", "kepler"])

/**
 * The architecture of each GeForce series, by the first two digits of its
 * model number: GTX 9xx is Maxwell, GTX 10xx Pascal, GTX 16xx and RTX 20xx
 * Turing (but the RTX 2050 is Ampere), RTX 30xx Ampere, RTX 40xx Lovelace
 * and RTX 50xx Blackwell.
 */
const geForceArchitecture = (description: string): string | undefined => {
  const model = /GeForce (?:GTX|RTX) (\d{3,4})\b/.exec(description)?.[1]
  if (model === undefined) return undefined
  if (model === "2050") return "ampere"
  const series: Record<string, string> = {
    "9": "maxwell",
    "10": "pascal",
    "16": "turing",
    "20": "turing",
    "30": "ampere",
    "40": "lovelace",
    "50": "blackwell"
  }
  return series[model.slice(0, model.length - 2)]
}

/**
 * The architectures on which Chrome on Windows practically never reports an
 * optional WebGPU feature, by Web3D Survey's shares for Windows
 * (https://web3dsurvey.com/webgpu/features/shader-f16/platform/Windows and
 * the pages of the other features). NVIDIA's Fermi and AMD's TeraScale, older
 * than every architecture there, appear in none of its reports, so no feature
 * is plausible on them; nor is `shader-f16`, which needs native 16-bit
 * arithmetic, on Fermi (https://developer.nvidia.com/blog/mixed-precision-programming-cuda-8/).
 * Read on 2026-11-12, the other architectures barred for the other features
 * have shares from 0% to 0.55%. For `texture-compression-unaligned` the
 * lowest, AMD's GCN 3 at 4.11% and Intel's Gen 8 at 14.55%, are far above
 * that, so its set holds only the architectures in no report.
 */
const unreported = ["fermi", "terascale-2"]
const featureAbsentOn: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["shader-f16", new Set([...unreported, "kepler", "maxwell", "pascal", "gcn-1", "gcn-2", "gcn-3", "gcn-4", "gen-8"])],
  ["subgroups", new Set([...unreported, "gen-8"])],
  ["subgroup-size-control", new Set([...unreported, "kepler", "gcn-2", "gcn-3", "gen-8"])],
  ["bgra8unorm-storage", new Set([...unreported, "gen-8"])],
  ["texture-formats-tier2", new Set([...unreported, "kepler", "gen-8"])],
  ["timestamp-query", new Set(unreported)],
  ["texture-compression-unaligned", new Set(unreported)]
])

type WebgpuFeature = NonNullable<Device["graphics"]["webgpu"]>["optionalFeatures"][number]

/**
 * The optional WebGPU features Chrome on Windows 10 cannot read, each with its
 * reason: Dawn enables each only with a query or shader model that Windows 10's
 * own Direct3D 12 runtime lacks. Only the Agility SDK brings a newer runtime to
 * Windows 10, and Dawn's option for it is off by default
 * (https://dawn.googlesource.com/dawn/+/8114a24a35eed1db88d1d897e8bd193a8c334712/scripts/dawn_features.gni),
 * where Chromium leaves it. Dawn reads `texture-compression-unaligned` from the
 * OPTIONS8 query
 * (https://dawn.googlesource.com/dawn/+/8114a24a35eed1db88d1d897e8bd193a8c334712/src/dawn/native/d3d12/D3D12Info.cpp),
 * which Windows' own runtime answers from Windows 11 on
 * (https://learn.microsoft.com/en-us/windows/win32/api/d3d12/ne-d3d12-d3d12_feature),
 * and enables `subgroup-size-control` from Shader Model 6.6
 * (https://dawn.googlesource.com/dawn/+/8114a24a35eed1db88d1d897e8bd193a8c334712/src/dawn/native/d3d12/PhysicalDeviceD3D12.cpp),
 * which Windows' own runtime has from Windows 11 on
 * (https://learn.microsoft.com/en-us/windows/win32/api/d3d12/ne-d3d12-d3d_shader_model).
 * The other optional features a Persona may hold need only queries and shader
 * models Windows 10's runtime has.
 */
const windows10Withholds: ReadonlyMap<WebgpuFeature, string> = new Map([
  [
    "texture-compression-unaligned",
    "Windows 10's own Direct3D 12 runtime does not answer the query Dawn reads it from"
  ],
  ["subgroup-size-control", "Dawn needs Shader Model 6.6 for it, which Windows 10's own Direct3D 12 runtime lacks"]
])

/**
 * The most threads of any Intel CPU with each generation of Intel's
 * integrated graphics, by Intel's specifications (https://ark.intel.com):
 * the Core i9-10900K's 20 for Gen 9, the Core i9-14900K's 32 for Gen 12 LP,
 * the Core Ultra 9 285K's 24 for Xe LPG.
 */
const intelThreads: ReadonlyMap<string, number> = new Map([
  ["gen-7", 8],
  ["gen-8", 8],
  ["gen-9", 20],
  ["gen-11", 8],
  ["gen-12lp", 32],
  ["xe-lpg", 24],
  ["xe-2lpg", 8]
])

/**
 * AMD's integrated GPUs by device id, since AMD's discrete GPUs share their
 * architectures, and Dawn's table classes Lucienne, a Vega design, as RDNA 2:
 * the most threads of any AMD CPU with each, by AMD's processor guide
 * (https://www.amd.com/content/dam/amd/en/documents/partner-hub/ryzen/amd-consumer-pocket-guide-ryzen-radeon-july-2024.pdf),
 * and whether its video block decodes AV1, which VCN 3 and later do
 * (https://en.wikipedia.org/wiki/Video_Core_Next).
 */
const amdIntegrated: ReadonlyMap<number, { readonly threads: number; readonly av1: boolean }> = new Map([
  // Raven Ridge and Picasso
  [0x15dd, { threads: 8, av1: false }],
  [0x15d8, { threads: 8, av1: false }],
  // Renoir, Lucienne and Cezanne
  [0x1636, { threads: 16, av1: false }],
  [0x164c, { threads: 16, av1: false }],
  [0x1638, { threads: 16, av1: false }],
  // Rembrandt, Phoenix, Phoenix 2, Raphael and Strix Point
  [0x1681, { threads: 16, av1: true }],
  [0x15bf, { threads: 16, av1: true }],
  [0x15c8, { threads: 12, av1: true }],
  [0x164e, { threads: 32, av1: true }],
  [0x150e, { threads: 24, av1: true }]
])

/** The most threads a CPU can have beside the GPU, for integrated GPUs. */
const mostThreads = (gpu: Device["graphics"]["gpu"]): number | undefined => {
  if (gpu.vendorId === 0x1002) return amdIntegrated.get(gpu.deviceId)?.threads
  if (gpu.vendorId !== 0x8086) return undefined
  const architecture = gpuArchitecture(gpu.vendorId, gpu.deviceId)
  return architecture === undefined ? undefined : intelThreads.get(architecture)
}

// GPU architectures without an AV1 decoder: NVIDIA's before Ampere
// (https://docs.nvidia.com/video-technologies/video-codec-sdk/13.0/nvdec-application-note/index.html#nvdec-capabilities),
// Intel's before Gen 12 (https://github.com/intel/media-driver#decodingencoding-features)
// and AMD's before RDNA 2, whose VCN 3 first decodes AV1
// (https://en.wikipedia.org/wiki/Video_Core_Next).
const withoutAv1 = new Set([
  "fermi",
  "kepler",
  "maxwell",
  "pascal",
  "volta",
  "turing",
  "gen-7",
  "gen-8",
  "gen-9",
  "gen-11",
  "terascale-2",
  "gcn-1",
  "gcn-2",
  "gcn-3",
  "gcn-4",
  "gcn-5",
  "rdna-1"
])

// AMD's Navi 24, the RDNA 2 chip of the Radeon RX 6400 and 6500 XT, decodes
// no AV1 (https://www.amd.com/en/products/graphics/desktops/radeon/6000-series/amd-radeon-rx-6500-xt.html).
const isNavi24 = (gpu: Device["graphics"]["gpu"]) => gpu.vendorId === 0x1002 && (gpu.deviceId & 0xffe0) === 0x7420

// GPU architectures without an HEVC decoder: NVIDIA's before Maxwell, and of
// Maxwell only its second generation's GM206, device ids 0x1400 to 0x143f
// (NVIDIA's table above); Intel's Gen 7, before Quick Sync's HEVC
// (https://en.wikipedia.org/wiki/Intel_Quick_Sync_Video); AMD's TeraScale and
// first GCN generations, before UVD 6 (https://en.wikipedia.org/wiki/Unified_Video_Decoder).
const withoutHevc = new Set(["fermi", "kepler", "gen-7", "terascale-2", "gcn-1", "gcn-2"])
const hasHevc = (gpu: Device["graphics"]["gpu"], architecture: string) =>
  !withoutHevc.has(architecture) && (architecture !== "maxwell" || (gpu.deviceId & 0xffc0) === 0x1400)

// Discrete GPUs of the last generations, which come with at least 8 GB of
// memory in practice. AMD's RDNA architectures also cover its recent
// integrated GPUs, which share at least as much.
const recentDiscrete = new Set(["turing", "ampere", "lovelace", "blackwell", "rdna-1", "rdna-2", "rdna-3", "rdna-4"])

// The height of Chrome's toolbars above a maximized Linux window's page, in DIPs.
const linuxToolbarsHeight = 87

// Windows draws invisible resize borders around a normal window, 8 pixels at
// 100% and fewer than that times the scale above it, so its rectangle may
// reach that far past the work area.
const invisibleBorder = 8

type Rule = (device: Device) => string | undefined

/**
 * The characters an EDID's monitor name descriptor holds, which Chrome's EDID
 * parser reads
 * (https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.112/ui/display/util/edid_parser.cc).
 */
const edidNameLength = 13

const rules: { readonly [Name in RuleName]: Rule } = {
  operatingSystem: ({ operatingSystem }) =>
    operatingSystem.name === "windows" || operatingSystem.name === "linux"
      ? undefined
      : "the library holds Windows and Linux devices only",
  windowsRelease: (device) => {
    const major = windowsMajor(device)
    // Windows 11 is 64-bit only:
    // https://support.microsoft.com/en-us/windows/32-bit-and-64-bit-windows-frequently-asked-questions-c6ca9541-8dce-4d48-0415-94a3faa2e13d
    if (onWindows11(device)) return device.operatingSystem.bitness === "64" ? undefined : "Windows 11 is 64-bit only"
    return major >= 1 && major <= 10
      ? undefined
      : "Chrome runs on Windows 10, whose platform versions are 1 to 10, and Windows 11, from 13"
  },
  gpuDeviceId: ({ graphics: { gpu } }) =>
    gpu.vendorId === qualcomm || gpu.deviceId <= 0xffff
      ? undefined
      : "an NVIDIA, AMD or Intel PCI device id has 16 bits",
  gpuArchitecture: ({ graphics: { gpu } }) =>
    gpuArchitecture(gpu.vendorId, gpu.deviceId) === undefined
      ? "Dawn's table names no architecture for the GPU, so it is not one Chrome knows"
      : undefined,
  gpuDescription: (device) =>
    (onLinux(device) ? linuxVendorNames : windowsVendorNames).get(device.graphics.gpu.vendorId)
        ?.test(device.graphics.gpu.description) === true
      ? undefined
      : "the description does not name a GPU of the device's vendor",
  gpuArm: ({ graphics: { gpu }, operatingSystem }) =>
    (gpu.vendorId === qualcomm) === (operatingSystem.architecture === "arm")
      ? undefined
      : "Windows on ARM runs on Qualcomm's GPUs, and Qualcomm's GPUs only on ARM",
  webgpuFeatures: ({ graphics: { webgpu } }) => {
    if (webgpu === null) return undefined
    const subgroups = webgpu.optionalFeatures.includes("subgroups")
    if (webgpu.optionalFeatures.includes("subgroup-size-control") && !subgroups) {
      return "subgroup-size-control needs subgroups"
    }
    return !subgroups || (webgpu.subgroupMinSize > 0 && webgpu.subgroupMaxSize > 0)
      ? undefined
      : "an adapter with subgroups reports their sizes"
  },
  webgpuArchitecture: ({ graphics: { gpu, webgpu } }) => {
    if (webgpu === null) return undefined
    const architecture = gpuArchitecture(gpu.vendorId, gpu.deviceId)
    if (architecture === "gen-9" && webgpu.optionalFeatures.some((feature) => feature.startsWith("subgroup"))) {
      return "Dawn offers no subgroups on Intel Gen 9"
    }
    if (architecture === "gen-12lp" && webgpu.subgroupMinSize > 8) {
      return "Dawn reports a smallest subgroup of at most 8 on Intel Gen 12 LP"
    }
    return undefined
  },
  windowsWebgpu: (device) => {
    const { webgpu } = device.graphics
    if (webgpu === null || windowsMajor(device) > 10) return undefined
    const withheld = [...windows10Withholds].find(([feature]) => webgpu.optionalFeatures.includes(feature))
    return withheld === undefined ? undefined : `Chrome on Windows 10 cannot read ${withheld[0]}: ${withheld[1]}`
  },
  colorDepth: ({ display }) =>
    display.colorDepth === (display.highDynamicRange ? 30 : 24)
      ? undefined
      : "Chrome reports a color depth of 30 with HDR on and 24 without",
  highDynamicRange: ({ display }) =>
    !display.highDynamicRange || display.colorGamut !== "srgb"
      ? undefined
      : "Chrome reports a gamut wider than sRGB with HDR on",
  taskbar: (device) => {
    const { display } = device
    const heightLost = display.height - display.availableHeight
    const widthLost = display.width - display.availableWidth
    if (onWindows11(device)) {
      return [0, 48].includes(heightLost) && widthLost === 0 && display.availableLeft === 0 &&
          display.availableTop === 0
        ? undefined
        : "Windows 11's taskbar is at the bottom and takes 48 pixels, or none when it hides"
    }
    const atTopOrBottom = widthLost === 0 && [0, 30, 40].includes(heightLost) &&
      [0, heightLost].includes(display.availableTop) && display.availableLeft === 0
    const atASide = heightLost === 0 && widthLost > 0 && [0, widthLost].includes(display.availableLeft) &&
      display.availableTop === 0
    return atTopOrBottom || atASide
      ? undefined
      : "Windows 10's taskbar takes 40 pixels at the top or bottom, 30 with small buttons, none when it hides, or a width at a side"
  },
  // Chrome's substitute for a missing device is UnavailableDeviceParams, in media/base/audio_parameters.cc.
  silentAudio: ({ audio, mediaDevices }) =>
    mediaDevices.audioOutput ||
      (audio.sampleRate === 44100 && audio.maxChannelCount === 2 && audio.periodFrames === 441)
      ? undefined
      : "without an audio output, Chrome reports 44100 Hz, 2 channels and a period of 441 frames",
  decoderProfiles: ({ media }) =>
    new Set(media.videoDecoders.map((decoder) => decoder.profile)).size === media.videoDecoders.length
      ? undefined
      : "each decoder profile has one largest size",
  decoderResolutions: ({ media }) =>
    media.videoDecoders.every((decoder) => decoder.profile === "h264" || decoder.maxResolution !== "1920x1088")
      ? undefined
      : "only H.264 has Chrome's 1920x1088 default; other profiles' sizes come from its ladder of probed sizes",
  h264Decoder: ({ media }) =>
    media.videoDecoders.some((decoder) => decoder.profile === "h264")
      ? undefined
      : "Chrome on Windows always reports a hardware H.264 decoder",
  extraFamilies: (device) => {
    const extras = device.fonts.extraFamilies.map((family) => family.toLowerCase())
    if (new Set(extras).size !== extras.length) {
      return "CSS matches font families regardless of case, so two names that differ only in case are one family"
    }
    const own = onWindows11(device) ? windows11Own : windows10Own
    const repeated = device.fonts.extraFamilies.find((family) => own.has(family.toLowerCase()))
    return repeated === undefined ? undefined : `${repeated} comes with Windows or one of its font packs`
  },
  linuxDesktop: (device) => {
    if (onLinux(device) === (device.linuxDesktop !== undefined)) return undefined
    return onLinux(device) ? "a Linux device holds its desktop" : "only a Linux device holds a Linux desktop"
  },
  linuxArchitecture: ({ operatingSystem }) =>
    operatingSystem.architecture === "x86"
      ? undefined
      : "the library holds x86 Linux devices only: no capture shows what Chrome on Linux ARM reports",
  linuxWorkArea: ({ display, linuxDesktop }) => {
    if (linuxDesktop?.displayServer === "wayland") {
      if (
        display.availableWidth !== display.width || display.availableHeight !== display.height ||
        display.availableLeft !== 0 || display.availableTop !== 0
      ) {
        return "Chrome under Wayland reports no work area, so its whole screen is available"
      }
      const compositor = linuxDesktop.waylandWorkArea
      return compositor === undefined || (compositor.width <= display.width && compositor.height <= display.height)
        ? undefined
        : "the compositor's work area lies inside the screen"
    }
    if (linuxDesktop?.waylandWorkArea !== undefined) {
      return "under X11 the display holds the work area, and only Wayland's compositor keeps its own"
    }
    return display.availableLeft + display.availableWidth <= display.width &&
        display.availableTop + display.availableHeight <= display.height
      ? undefined
      : "the work area lies inside the screen"
  },
  linuxWindow: ({ display, linuxDesktop, window }) => {
    if (window.bookmarksBar) return "the browser presents Chrome's window on Linux without the bookmarks bar only"
    const wayland = linuxDesktop?.displayServer === "wayland"
    if (!wayland && !presentedX11Scales.has(display.devicePixelRatio)) {
      return "the browser presents Chrome's window under X11 at scales 1 and 2 only"
    }
    if (linuxDesktop === undefined) return undefined
    // The browser places a restored window's page half the frame's width in
    // from each side, and that plus 3 DIPs above the frame's bottom. A
    // maximized window's desktop is held to the same frames: the frame is the
    // theme's, which the device holds whatever its window, and the browser
    // presents none Chrome was not measured with.
    const { frame } = linuxDesktop
    if (frame.width === 0 || frame.width % 2 !== 0) {
      return "the browser presents Chrome's frame on Linux with sides of equal, nonzero width only"
    }
    if (frame.height < frame.width / 2 + 3) {
      return "the frame is shorter than the part of it Chrome draws below the page"
    }
    // A maximized window fills the work area with no frame, its page below
    // Chrome's toolbars: the compositor's work area under Wayland, the
    // display's under X11.
    if (window.state === "maximized") {
      if (!wayland && display.devicePixelRatio !== 1) {
        return "the browser presents a maximized window under X11 at a scale of 1 only"
      }
      const height = wayland ? linuxDesktop.waylandWorkArea?.height : display.availableHeight
      if (height === undefined) {
        return "a maximized window under Wayland fills the compositor's work area, which the device must hold"
      }
      return height > linuxToolbarsHeight
        ? undefined
        : "the work area leaves no room for the page below Chrome's toolbars"
    }
    if (wayland && (window.x !== 0 || window.y !== 0)) {
      return "Chrome under Wayland gets no position, so its window is at 0,0"
    }
    return window.width > frame.width && window.height > frame.height
      ? undefined
      : "the window leaves no room for the page inside Chrome's frame"
  },
  // Under X11, Chrome counts an `eDP` or `LVDS` output as built in and names
  // it "Built-in display", its message `IDS_DISPLAY_NAME_INTERNAL`, localized,
  // and names any other screen by its EDID's monitor name
  // (https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.112/ui/base/x/x11_display_util.cc,
  // https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.112/ui/strings/ui_strings.grd).
  // Under Wayland it takes the compositor's description and counts no screen
  // as built in
  // (https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.112/ui/ozone/platform/wayland/host/wayland_screen.cc).
  // The library's Sessions present it in English.
  linuxScreen: ({ display, linuxDesktop }) => {
    // Without a desktop the display server is unknown, which `linuxDesktop` reports.
    if (linuxDesktop === undefined) return undefined
    const label = display.label ?? ""
    const wayland = linuxDesktop.displayServer === "wayland"
    if (display.isInternal === true) {
      if (wayland) return "Chrome under Wayland reports no screen built in"
      return label === "Built-in display" ? undefined : "Chrome under X11 names a built-in screen \"Built-in display\""
    }
    return wayland || label.length <= edidNameLength
      ? undefined
      : `Chrome under X11 names a screen by its EDID's monitor name, of ${edidNameLength} characters at most`
  },
  // Chrome on Linux gives a WebGPU adapter only to Intel's Gen 12 and later
  // (https://developer.chrome.com/blog/new-in-webgpu-144) and, under Wayland,
  // to "modern NVIDIA drivers (2024-05)" (https://developer.chrome.com/blog/new-in-webgpu-147-148).
  // It is rolling WebGPU out to them, so a device there may lack an adapter.
  linuxWebgpu: ({ graphics: { gpu, webgpu }, linuxDesktop }) => {
    if (webgpu === null) return undefined
    const architecture = gpuArchitecture(gpu.vendorId, gpu.deviceId)
    const intel = gpu.vendorId === 0x8086 && architecture !== undefined && !intelBeforeGen12.has(architecture)
    const nvidia = gpu.vendorId === 0x10de && linuxDesktop?.displayServer === "wayland" &&
      architecture !== undefined && !nvidiaLegacy.has(architecture)
    return intel || nvidia
      ? undefined
      : "Chrome on Linux gives a WebGPU adapter to Intel's Gen 12 and later, and to NVIDIA's from Maxwell under Wayland, only"
  },
  linuxMedia: ({ media }) =>
    media.videoDecoders.length === 0 && media.videoEncoders.length === 0
      ? undefined
      : "Chrome on Linux decodes and encodes video in software unless started with switches",
  linuxAudio: ({ audio, mediaDevices }) => {
    if (!mediaDevices.audioOutput) {
      return "the library holds Linux devices with an audio output only: Chrome on Linux was not measured without one"
    }
    return audio.periodFrames === 512 ? undefined : "Chrome on Linux asks PulseAudio for 512 frames"
  },
  linuxFonts: ({ fonts }) =>
    fonts.extraFamilies.length === 0 ? undefined : "a Linux device's fonts are its desktop's font set alone",
  gpuModel: ({ graphics: { gpu } }) => {
    const named = gpu.vendorId === 0x10de ? geForceArchitecture(gpu.description) : undefined
    return named === undefined || named === gpuArchitecture(gpu.vendorId, gpu.deviceId)
      ? undefined
      : `the description names a ${named} GeForce`
  },
  webgpuSupport: ({ graphics: { gpu, webgpu } }) => {
    const architecture = gpuArchitecture(gpu.vendorId, gpu.deviceId)
    if (webgpu === null || architecture === undefined) return undefined
    const absent = webgpu.optionalFeatures.find((feature) => featureAbsentOn.get(feature)?.has(architecture))
    return absent === undefined ? undefined : `${architecture} GPUs practically never report ${absent}`
  },
  threads: ({ graphics: { gpu }, hardware }) => {
    if (hardware.concurrency % 2 !== 0 || hardware.concurrency > 64) {
      return "a desktop or laptop CPU has an even number of threads, up to 64"
    }
    const most = mostThreads(gpu)
    return most === undefined || hardware.concurrency <= most
      ? undefined
      : `no CPU with this integrated GPU has more than ${most} threads`
  },
  memory: ({ graphics: { gpu }, hardware }) => {
    const architecture = gpuArchitecture(gpu.vendorId, gpu.deviceId)
    return architecture !== undefined && recentDiscrete.has(architecture) && hardware.deviceMemory !== null &&
        hardware.deviceMemory < 8
      ? "a recent GPU rarely comes with less than 8 GB of memory"
      : undefined
  },
  av1Decoder: ({ graphics: { gpu }, media }) => {
    const architecture = gpuArchitecture(gpu.vendorId, gpu.deviceId)
    const lacksAv1 = architecture !== undefined &&
      (withoutAv1.has(architecture) || isNavi24(gpu) ||
        (gpu.vendorId === 0x1002 && amdIntegrated.get(gpu.deviceId)?.av1 === false))
    return lacksAv1 && media.videoDecoders.some((decoder) => decoder.profile.startsWith("av1"))
      ? "the GPU has no AV1 decoder"
      : undefined
  },
  hevcDecoder: ({ graphics: { gpu }, media }) => {
    const architecture = gpuArchitecture(gpu.vendorId, gpu.deviceId)
    const lacksHevc = architecture !== undefined && !hasHevc(gpu, architecture)
    return lacksHevc && media.videoDecoders.some((decoder) => decoder.profile.startsWith("hevc"))
      ? "the GPU has no HEVC decoder"
      : undefined
  },
  panel: (device) => {
    const { display } = device
    if (display.textScale !== undefined) return "the panel rule does not cover text scaling yet"
    const scale = display.devicePixelRatio
    const isPanel = (toReported: (length: number) => number) =>
      panels.some(([width, height]) => toReported(width) === display.width && toReported(height) === display.height)
    const fits = onLinux(device)
      ? (device.linuxDesktop?.displayServer === "x11" ? x11Scales : waylandScales).has(scale) &&
        display.width * display.height >= smallestLogicalArea && isPanel((length) => length / scale)
      : windowsScales.has(scale) && isPanel((length) => Math.ceil(length / scale))
    return fits ? undefined : "the display is not a common panel at one of its desktop's common scales"
  },
  // Chrome on Windows names a screen by the name Windows takes from its EDID
  // (https://chromium.googlesource.com/chromium/src/+/refs/tags/159.0.8154.112/ui/display/win/screen_win.cc).
  // Unlike under X11, where Chrome's own parser reads the EDID, Windows gives
  // the name, and Chromium's source doesn't show Windows' limit, so the
  // descriptor's 13 characters are a plausibility rule here.
  windowsScreen: ({ display }) =>
    (display.label ?? "").length <= edidNameLength
      ? undefined
      : `Chrome on Windows names a screen by its EDID's monitor name, of ${edidNameLength} characters at most`,
  windowInWorkArea: (device) => {
    const { display, window } = device
    if (window.state === "maximized") return undefined
    if (onLinux(device)) {
      // A Linux window is in DIPs, as the work area is, and has no invisible border.
      const inside = window.x >= display.availableLeft && window.y >= display.availableTop &&
        window.x + window.width <= display.availableLeft + display.availableWidth &&
        window.y + window.height <= display.availableTop + display.availableHeight
      return inside ? undefined : "the window reaches past the work area"
    }
    // The window is in device pixels, the work area in CSS pixels.
    const scale = display.devicePixelRatio
    const border = invisibleBorder * scale
    const inside = window.x >= (display.availableLeft - invisibleBorder) * scale &&
      window.x + window.width <= (display.availableLeft + display.availableWidth) * scale + border &&
      window.y >= display.availableTop * scale &&
      window.y + window.height <= (display.availableTop + display.availableHeight) * scale + border
    return inside ? undefined : "the window reaches past the work area"
  }
}

/**
 * The rules an entry breaks: every hard rule its device breaks, and every
 * plausibility rule it breaks without an exemption, of the rules that hold on
 * its operating system. An exemption from a rule the device keeps is a breach
 * of that rule too, so that none outlives its reason.
 */
export const check = (entry: Entry): ReadonlyArray<Breach> => {
  const exempt = new Set<RuleName>(entry.exemptions?.map((exemption) => exemption.rule))
  return [...hardRuleNames, ...plausibilityRuleNames].flatMap((rule): ReadonlyArray<Breach> => {
    const message = appliesTo(rule, entry.device) ? rules[rule](entry.device) : undefined
    if (exempt.has(rule)) {
      return message === undefined ? [{ rule, message: "exempt from a rule the device keeps" }] : []
    }
    return message === undefined ? [] : [{ rule, message }]
  })
}

/** The parts of a device no source covers; only a Linux device has a desktop to cover. */
export const uncovered = (entry: Entry): ReadonlyArray<typeof devicePartNames[number]> => {
  const covered = new Set(entry.sources.flatMap((source) => source.covers))
  return devicePartNames.filter((part) =>
    !covered.has(part) && (part !== "linuxDesktop" || entry.device.linuxDesktop !== undefined)
  )
}

/**
 * Whether a document or a capture, not judgment, gives the GPU's identity. No
 * public table holds the description each driver reports for each device id,
 * so the pair must come from one device's record, where review can check it.
 */
export const gpuIdentityDocumented = (entry: Entry): boolean =>
  entry.sources.some((source) => source.kind !== "judged" && source.covers.includes("graphics.gpu"))

/**
 * Whether the measured graphics values come from at most one capture, which
 * several sources may name. WebGL and WebGPU values depend on the GPU and its
 * driver together, so values measured on two devices would describe neither.
 */
export const graphicsFromOneCapture = (entry: Entry): boolean =>
  new Set(
    entry.sources.flatMap((source) =>
      source.kind === "measured" && source.covers.some((part) => part.startsWith("graphics.")) ? [source.capture] : []
    )
  ).size <= 1

/** An entry of the library cannot be used. */
export class PersonaLibraryError extends Schema.TaggedError<PersonaLibraryError>()("PersonaLibraryError", {
  /** The entry's file name, or the library's folder where the folder itself cannot be read. */
  entry: Schema.String,
  /** Why, in the Engine's own words, or the system's where a file or folder cannot be read. */
  reason: Schema.String,
  /**
   * What the decoder said of an entry it could not read, which can quote the
   * file's own keys and values: for the person who installed the build, whose
   * files they are, and not for a client of the Engine.
   */
  content: Schema.optional(Schema.String)
}) {}

const unreadable = (entry: string) => (error: { readonly message: string }) =>
  new PersonaLibraryError({ entry, reason: error.message })

const undecodable = (entry: string) => (error: { readonly message: string }) =>
  new PersonaLibraryError({ entry, reason: "this release cannot read it", content: error.message })

const decodeEntry = Schema.decodeUnknownEffect(Schema.fromJsonString(Entry), { onExcessProperty: "error" })

/**
 * Reads every entry in a directory, one `<id>.json` file each, in the order
 * of their file names, with each file's name. Only their structure is
 * checked: `load` checks the rest.
 */
export const read = Effect.fn("PersonaLibrary.read")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = yield* fs.readDirectory(directory).pipe(
    Effect.mapError((error) =>
      new PersonaLibraryError({
        entry: directory,
        reason: error.reason._tag === "NotFound" ? "there is no such folder" : error.message
      })
    )
  )
  const entries: Array<readonly [string, Entry]> = []
  for (const name of names.filter((file) => file.endsWith(".json")).toSorted()) {
    const text = yield* fs.readFileString(path.join(directory, name)).pipe(Effect.mapError(unreadable(name)))
    entries.push([name, yield* decodeEntry(text).pipe(Effect.mapError(undecodable(name)))])
  }
  return entries
})

/**
 * Whether a device presents a Windows release before Windows 11, which the
 * library does not ship: no capture shows what Chrome reports on Windows 10 at
 * the library's version. Chrome runs there, so `load` refuses such a device
 * rather than `check`, which keeps judging a Windows 10 device by the Windows
 * 10 rules above.
 */
const beforeWindows11 = (device: Device) => device.operatingSystem.name === "windows" && !onWindows11(device)

/**
 * Why an entry, read from the file `name`, cannot be used with the browser at
 * `browserVersion`. A misnamed file's reason leaves out the device's id: the
 * reason reaches a client of the Engine in a Session's refusal, which needs
 * none of the library's contents, and the person who installed the build
 * finds the id in the file the error names.
 */
const reasons = (name: string, entry: Entry, browserVersion: string): ReadonlyArray<string> => [
  ...(name === `${entry.device.id}.json` ? [] : ["the file is not named after its device's id"]),
  ...(entry.device.browserVersion === browserVersion
    ? []
    : [`the device is for Chrome ${entry.device.browserVersion}, not ${browserVersion}`]),
  ...(beforeWindows11(entry.device)
    ? ["the library presents Windows 11 only: no capture shows what Chrome on Windows 10 reports at this version"]
    : []),
  ...uncovered(entry).map((part) => `no source covers ${part}`),
  ...(gpuIdentityDocumented(entry) ? [] : ["only judgment covers graphics.gpu, which needs a document or a capture"]),
  ...(graphicsFromOneCapture(entry) ? [] : ["the measured graphics values come from more than one capture"]),
  ...check(entry).map((breach) => `${breach.rule}: ${breach.message}`)
]

/**
 * Reads every entry in a directory and checks it: its structure, its file
 * name, its browser version against `browserVersion`, its Windows release,
 * its sources and its rules. Fails on the first entry that does not pass,
 * with every reason it does not.
 */
export const load = Effect.fn("PersonaLibrary.load")(function*(directory: string, browserVersion: string) {
  const entries = yield* read(directory)
  for (const [name, entry] of entries) {
    const found = reasons(name, entry, browserVersion)
    if (found.length > 0) return yield* new PersonaLibraryError({ entry: name, reason: found.join("; ") })
  }
  return entries.map(([, entry]) => entry)
})

/**
 * A device of the library, to probe the browser with. The library ships with
 * the Engine, so an empty one is a broken install, and fails.
 */
export const anyDevice = Effect.fn("PersonaLibrary.anyDevice")(function*(directory: string) {
  const [first] = yield* read(directory)
  if (first === undefined) return yield* new PersonaLibraryError({ entry: directory, reason: "it holds no entries" })
  return first[1].device
})
