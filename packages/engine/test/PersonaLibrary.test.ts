// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, FileSystem, Path, Schema } from "effect"
import { decodePersona } from "xrio-contract"
import {
  anyDevice,
  check,
  complete,
  type Device,
  devicePartNames,
  type Entry,
  Entry as EntrySchema,
  gpuArchitecture,
  gpuIdentityDocumented,
  graphicsFromOneCapture,
  load,
  type RuleName,
  uncovered
} from "../src/PersonaLibrary.ts"

/** A maximized window without the bookmarks bar, as every library device has. */
const maximized = { state: "maximized", bookmarksBar: false } as const

const version = "156.0.8078.80"

const windows11 = {
  name: "windows",
  platformVersion: "19.0.0",
  architecture: "x86",
  bitness: "64",
  wow64: false
} as const

/** A Windows 11 laptop with a 1920x1080 panel at 125%, which breaks no rule. */
const device: Device = {
  schemaVersion: 1,
  id: "test-laptop",
  browserVersion: version,
  operatingSystem: windows11,
  hardware: { concurrency: 8, deviceMemory: 16, cpuPerformance: 2 },
  display: {
    width: 1536,
    height: 864,
    availableWidth: 1536,
    availableHeight: 816,
    colorDepth: 24,
    pixelDepth: 24,
    devicePixelRatio: 1.25,
    availableLeft: 0,
    availableTop: 0,
    colorGamut: "srgb",
    highDynamicRange: false,
    // A laptop's built-in panel, whose EDID gives no name.
    label: "",
    isInternal: true
  },
  input: { maxTouchPoints: 0, pointer: "fine", hover: true },
  window: maximized,
  preferences: { reducedMotion: false, reducedTransparency: false },
  fonts: { extraFamilies: [] },
  graphics: {
    gpu: { vendorId: 0x8086, deviceId: 0x9a49, description: "Intel(R) Iris(R) Xe Graphics" },
    webgl: { maxSamples: 8 },
    webgpu: { subgroupMinSize: 8, subgroupMaxSize: 16, optionalFeatures: ["subgroups", "subgroup-size-control"] }
  },
  audio: {
    sampleRate: 48000,
    maxChannelCount: 2,
    periodFrames: 480,
    outputLatencyMs: { interactive: 48, balanced: 40, playback: 48 }
  },
  mediaDevices: { audioInput: true, videoInput: true, audioOutput: true },
  media: { videoDecoders: [{ profile: "h264", maxResolution: "4096x4096", portrait: false }], videoEncoders: [] }
}

const entry: Entry = {
  device,
  weight: 1,
  model: "14-inch laptop, Iris Xe graphics, 1920x1080 at 125%",
  commonness: "a test fixture",
  sources: [
    { kind: "judged", covers: devicePartNames, reason: "a test fixture" },
    { kind: "documented", covers: ["graphics.gpu"], reference: "https://example.com/specifications" }
  ]
}

const withDevice = (changes: Partial<Device>): Entry => ({ ...entry, device: { ...device, ...changes } })
const withDisplay = (changes: Partial<Device["display"]>) => withDevice({ display: { ...device.display, ...changes } })
const withGpu = (changes: Partial<Device["graphics"]["gpu"]>) =>
  withDevice({ graphics: { ...device.graphics, gpu: { ...device.graphics.gpu, ...changes } } })
const onWindows10 = { ...windows11, platformVersion: "10.0.0" }
/**
 * The fixture on Windows 10, which breaks no rule: with Windows 10's 40-pixel
 * taskbar, and without the `subgroup-size-control` its Chrome cannot read.
 */
const withWindows10 = (changes: Partial<Device>): Entry =>
  withDevice({
    operatingSystem: onWindows10,
    display: { ...device.display, availableHeight: 824 },
    graphics: {
      ...device.graphics,
      webgpu: { subgroupMinSize: 8, subgroupMaxSize: 16, optionalFeatures: ["subgroups"] }
    },
    ...changes
  })

const linux = { name: "linux", platformVersion: "", architecture: "x86", bitness: "64", wow64: false } as const

/** Ubuntu 24.04's GNOME on Wayland, as the acceptance tests' Ubuntu 24.04 Session has it. */
const ubuntuWayland: NonNullable<Device["linuxDesktop"]> = {
  displayServer: "wayland",
  fontSet: "ubuntu-24.04",
  systemUiFamily: "Ubuntu Sans",
  frame: { width: 20, height: 110 },
  selection: { background: "#f9ccbc", foreground: "#000000" },
  keyboardLayout: "us"
}

/**
 * A 14-inch laptop with Ubuntu 24.04's GNOME on Wayland and Intel UHD 620, at
 * 1920x1080 and 100%, with its first window as Chrome opens it, which breaks
 * no rule.
 */
const linuxDevice: Device = {
  ...device,
  id: "test-linux-laptop",
  operatingSystem: linux,
  display: {
    ...device.display,
    width: 1920,
    height: 1080,
    availableWidth: 1920,
    availableHeight: 1080,
    devicePixelRatio: 1,
    // GNOME's name for a laptop's panel, which Chrome under Wayland counts as not built in.
    label: "Built-in display",
    isInternal: false
  },
  window: { state: "normal", bookmarksBar: false, x: 0, y: 0, width: 945, height: 1060 },
  graphics: {
    gpu: { vendorId: 0x8086, deviceId: 0x5917, description: "Mesa Intel(R) UHD Graphics 620 (KBL GT2)" },
    webgl: { maxSamples: 16 },
    webgpu: null
  },
  audio: { ...device.audio, periodFrames: 512 },
  media: { videoDecoders: [], videoEncoders: [] },
  linuxDesktop: ubuntuWayland
}

const linuxEntry: Entry = {
  ...entry,
  device: linuxDevice,
  model: "14-inch laptop, Intel UHD 620, Ubuntu 24.04 on Wayland, 1920x1080 at 100%"
}

const withLinux = (changes: Partial<Device>): Entry => ({ ...linuxEntry, device: { ...linuxDevice, ...changes } })

/**
 * A desktop with Linux Mint's Cinnamon under X11, its 40-pixel panel at the
 * bottom and an RTX 3060, with its first window as Chrome opens it.
 */
const linuxX11: Device = {
  ...linuxDevice,
  id: "test-linux-desktop",
  display: { ...linuxDevice.display, availableHeight: 1040, label: "DELL P2419H" },
  window: { state: "normal", bookmarksBar: false, x: 10, y: 10, width: 945, height: 1020 },
  graphics: {
    gpu: { vendorId: 0x10de, deviceId: 0x2504, description: "NVIDIA GeForce RTX 3060/PCIe/SSE2" },
    webgl: { maxSamples: 8 },
    webgpu: null
  },
  linuxDesktop: {
    displayServer: "x11",
    fontSet: "mint-22.3",
    systemUiFamily: "Ubuntu",
    frame: { width: 44, height: 131 },
    selection: { background: "#1f9ede", foreground: "#ffffff" },
    keyboardLayout: "us"
  }
}
const withLinuxX11 = (changes: Partial<Device>): Entry => ({ ...linuxEntry, device: { ...linuxX11, ...changes } })
const { linuxDesktop: _, ...withoutDesktop } = linuxDevice
const adapter = { subgroupMinSize: 0, subgroupMaxSize: 0, optionalFeatures: [] } as const

const broken = (subject: Entry) => check(subject).map((breach) => breach.rule)

describe("check", () => {
  it("passes a device that breaks no rule", () => {
    // The fixture's screen is a Windows laptop's unnamed built-in panel.
    assert.deepStrictEqual(check(entry), [])
    // A monitor with the longest name an EDID holds.
    assert.deepStrictEqual(check(withDisplay({ label: "DELL S2721DGF", isInternal: false })), [])
    assert.deepStrictEqual(check(linuxEntry), [])
    assert.deepStrictEqual(check({ ...linuxEntry, device: linuxX11 }), [])
    // Ubuntu's top bar and dock, which its compositor keeps from a maximized window.
    const ubuntuWorkArea = { ...ubuntuWayland, waylandWorkArea: { width: 1854, height: 1048 } }
    assert.deepStrictEqual(check(withLinux({ linuxDesktop: ubuntuWorkArea })), [])
    assert.deepStrictEqual(check(withLinux({ window: maximized, linuxDesktop: ubuntuWorkArea })), [])
    assert.deepStrictEqual(check(withLinuxX11({ window: maximized })), [])
    // GNOME's names for a laptop's panel and a monitor, and Chrome's under X11
    // for a laptop's panel and a monitor's EDID name.
    for (const label of ["Built-in display", "Dell Inc. 24\""]) {
      assert.deepStrictEqual(check(withLinux({ display: { ...linuxDevice.display, label } })), [])
    }
    const x11Panel = { ...linuxX11.display, label: "Built-in display", isInternal: true }
    assert.deepStrictEqual(check(withLinuxX11({ display: x11Panel })), [])
    // The longest name an EDID holds, 13 characters.
    assert.deepStrictEqual(check(withLinuxX11({ display: { ...linuxX11.display, label: "DELL S2721DGF" } })), [])
  })

  it.each<readonly [string, Entry, RuleName]>([
    [
      "a Mac",
      withDevice({
        operatingSystem: { ...windows11, name: "macos", platformVersion: "15.5.0" }
      }),
      "operatingSystem"
    ],
    [
      "Windows 8.1, which Chrome no longer supports",
      withWindows10({ operatingSystem: { ...onWindows10, platformVersion: "0.3.0" } }),
      "windowsRelease"
    ],
    ...["11.0.0", "12.0.0"].map((platformVersion): readonly [string, Entry, RuleName] => [
      `platform version ${platformVersion}, which no Windows reports`,
      withDevice({
        operatingSystem: { ...windows11, platformVersion },
        display: { ...device.display, availableHeight: 824 }
      }),
      "windowsRelease"
    ]),
    ["an Intel device id longer than 16 bits", withGpu({ deviceId: 0x19a49 }), "gpuDeviceId"],
    ["an Intel GPU with an NVIDIA description", withGpu({ description: "NVIDIA GeForce RTX 4060" }), "gpuDescription"],
    ["an Intel GPU Dawn does not know", withGpu({ deviceId: 0x0001 }), "gpuArchitecture"],
    [
      "subgroups on Intel Gen 9",
      withDevice({
        graphics: {
          gpu: { vendorId: 0x8086, deviceId: 0x5917, description: "Intel(R) UHD Graphics 620" },
          webgl: { maxSamples: 8 },
          webgpu: { subgroupMinSize: 8, subgroupMaxSize: 16, optionalFeatures: ["subgroups"] }
        }
      }),
      "webgpuArchitecture"
    ],
    [
      "a smallest subgroup of 16 on Intel Gen 12 LP",
      withDevice({
        graphics: {
          ...device.graphics,
          webgpu: { subgroupMinSize: 16, subgroupMaxSize: 32, optionalFeatures: ["subgroups"] }
        }
      }),
      "webgpuArchitecture"
    ],
    [
      "Windows on ARM with an Intel GPU",
      withDevice({ operatingSystem: { ...windows11, architecture: "arm" } }),
      "gpuArm"
    ],
    [
      "a Qualcomm GPU on x86",
      withGpu({ vendorId: 0x4d4f4351, deviceId: 0x36334330, description: "Qualcomm(R) Adreno(TM) X1-85 GPU" }),
      "gpuArm"
    ],
    [
      "subgroup-size-control without subgroups",
      withDevice({
        graphics: {
          ...device.graphics,
          webgpu: { subgroupMinSize: 8, subgroupMaxSize: 16, optionalFeatures: ["subgroup-size-control"] }
        }
      }),
      "webgpuFeatures"
    ],
    [
      "texture-compression-unaligned on Windows 10",
      withWindows10({
        graphics: {
          ...device.graphics,
          webgpu: { subgroupMinSize: 8, subgroupMaxSize: 16, optionalFeatures: ["texture-compression-unaligned"] }
        }
      }),
      "windowsWebgpu"
    ],
    [
      "subgroup-size-control on Windows 10",
      withWindows10({
        graphics: {
          ...device.graphics,
          webgpu: { subgroupMinSize: 8, subgroupMaxSize: 16, optionalFeatures: ["subgroups", "subgroup-size-control"] }
        }
      }),
      "windowsWebgpu"
    ],
    [
      "subgroups without their sizes",
      withDevice({
        graphics: {
          ...device.graphics,
          webgpu: { subgroupMinSize: 0, subgroupMaxSize: 0, optionalFeatures: ["subgroups"] }
        }
      }),
      "webgpuFeatures"
    ],
    ["a color depth of 30 without HDR", withDisplay({ colorDepth: 30, pixelDepth: 30 }), "colorDepth"],
    [
      "a color depth of 24 with HDR",
      withDisplay({ highDynamicRange: true, colorGamut: "p3" }),
      "colorDepth"
    ],
    [
      "HDR with an sRGB gamut",
      withDisplay({ highDynamicRange: true, colorDepth: 30, pixelDepth: 30 }),
      "highDynamicRange"
    ],
    ["Windows 11 with a 40-pixel taskbar", withDisplay({ availableHeight: 824 }), "taskbar"],
    ["Windows 11 with its taskbar at the top", withDisplay({ availableTop: 48 }), "taskbar"],
    [
      "Windows 11 with its taskbar at a side",
      withDisplay({ availableHeight: 864, availableWidth: 1474, availableLeft: 62 }),
      "taskbar"
    ],
    ["Windows 10 with a 48-pixel taskbar", withWindows10({ display: device.display }), "taskbar"],
    [
      "no audio output, with a device's own period",
      withDevice({
        mediaDevices: { ...device.mediaDevices, audioOutput: false },
        audio: { ...device.audio, sampleRate: 44100 }
      }),
      "silentAudio"
    ],
    ["an extra family of the Hebrew pack", withDevice({ fonts: { extraFamilies: ["Aharoni"] } }), "extraFamilies"],
    [
      "no audio output, with a device's own rate",
      withDevice({ mediaDevices: { ...device.mediaDevices, audioOutput: false } }),
      "silentAudio"
    ],
    [
      "no H.264 decoder",
      withDevice({
        media: {
          videoDecoders: [{ profile: "vp9Profile0", maxResolution: "16384x16384", portrait: false }],
          videoEncoders: []
        }
      }),
      "h264Decoder"
    ],
    ["an extra family Windows has", withDevice({ fonts: { extraFamilies: ["Arial"] } }), "extraFamilies"],
    [
      "an extra family Windows has, in another case",
      withDevice({ fonts: { extraFamilies: ["segoe ui"] } }),
      "extraFamilies"
    ],
    ["an extra family of a font pack", withDevice({ fonts: { extraFamilies: ["Meiryo"] } }), "extraFamilies"],
    [
      "an extra family Windows 11 has",
      withDevice({ fonts: { extraFamilies: ["Cascadia Code"] } }),
      "extraFamilies"
    ],
    [
      "two extra families that differ only in case",
      withDevice({ fonts: { extraFamilies: ["Example Font", "example font"] } }),
      "extraFamilies"
    ],
    [
      "an RTX 4060's device id with a GTX 1060's description",
      withGpu({ vendorId: 0x10de, deviceId: 0x2882, description: "NVIDIA GeForce GTX 1060 6GB" }),
      "gpuModel"
    ],
    [
      "shader-f16 on a Pascal GPU",
      withDevice({
        graphics: {
          gpu: { vendorId: 0x10de, deviceId: 0x1c03, description: "NVIDIA GeForce GTX 1060 6GB" },
          webgl: { maxSamples: 8 },
          webgpu: { subgroupMinSize: 32, subgroupMaxSize: 32, optionalFeatures: ["shader-f16"] }
        }
      }),
      "webgpuSupport"
    ],
    [
      "subgroups on a Fermi GPU",
      withDevice({
        graphics: {
          gpu: { vendorId: 0x10de, deviceId: 0x0dc4, description: "NVIDIA GeForce GTS 450" },
          webgl: { maxSamples: 8 },
          webgpu: { subgroupMinSize: 32, subgroupMaxSize: 32, optionalFeatures: ["subgroups"] }
        }
      }),
      "webgpuSupport"
    ],
    [
      "texture-compression-unaligned on a Fermi GPU",
      withDevice({
        graphics: {
          gpu: { vendorId: 0x10de, deviceId: 0x0dc4, description: "NVIDIA GeForce GTS 450" },
          webgl: { maxSamples: 8 },
          webgpu: { subgroupMinSize: 32, subgroupMaxSize: 32, optionalFeatures: ["texture-compression-unaligned"] }
        }
      }),
      "webgpuSupport"
    ],
    [
      "64 threads with Intel UHD Graphics 620",
      withDevice({
        hardware: { ...device.hardware, concurrency: 64 },
        graphics: {
          ...device.graphics,
          gpu: { vendorId: 0x8086, deviceId: 0x5917, description: "Intel(R) UHD Graphics 620" },
          webgpu: null
        }
      }),
      "threads"
    ],
    [
      "64 threads with a Ryzen 5000's integrated GPU",
      withDevice({
        hardware: { ...device.hardware, concurrency: 64 },
        graphics: {
          ...device.graphics,
          gpu: { vendorId: 0x1002, deviceId: 0x1638, description: "AMD Radeon(TM) Graphics" },
          webgpu: null
        }
      }),
      "threads"
    ],
    [
      "two largest sizes for H.264",
      withDevice({
        media: {
          videoDecoders: [
            { profile: "h264", maxResolution: "1920x1088", portrait: false },
            { profile: "h264", maxResolution: "4096x4096", portrait: false }
          ],
          videoEncoders: []
        }
      }),
      "decoderProfiles"
    ],
    [
      "a VP9 decoder at H.264's default size",
      withDevice({
        media: {
          videoDecoders: [
            { profile: "h264", maxResolution: "4096x4096", portrait: false },
            { profile: "vp9Profile0", maxResolution: "1920x1088", portrait: false }
          ],
          videoEncoders: []
        }
      }),
      "decoderResolutions"
    ],
    [
      "32-bit Windows 11",
      withDevice({ operatingSystem: { ...windows11, bitness: "32", wow64: false } }),
      "windowsRelease"
    ],
    [
      "an AV1 decoder on Lucienne's integrated GPU",
      withDevice({
        graphics: {
          ...device.graphics,
          gpu: { vendorId: 0x1002, deviceId: 0x164c, description: "AMD Radeon(TM) Graphics" },
          webgpu: null
        },
        media: {
          videoDecoders: [
            { profile: "h264", maxResolution: "4096x4096", portrait: false },
            { profile: "av1Main", maxResolution: "8192x8192", portrait: false }
          ],
          videoEncoders: []
        }
      }),
      "av1Decoder"
    ],
    [
      "a 1920x1080 panel at 175%, rounded down",
      withDisplay({ width: 1097, height: 617, availableWidth: 1097, availableHeight: 569, devicePixelRatio: 1.75 }),
      "panel"
    ],
    [
      "an AV1 decoder on a Radeon RX 6500 XT",
      withDevice({
        graphics: {
          gpu: { vendorId: 0x1002, deviceId: 0x743f, description: "AMD Radeon RX 6500 XT" },
          webgl: { maxSamples: 8 },
          webgpu: null
        },
        media: {
          videoDecoders: [
            { profile: "h264", maxResolution: "4096x4096", portrait: false },
            { profile: "av1Main", maxResolution: "8192x8192", portrait: false }
          ],
          videoEncoders: []
        }
      }),
      "av1Decoder"
    ],
    [
      "an HEVC decoder on a first-generation Maxwell GPU",
      withDevice({
        graphics: {
          gpu: { vendorId: 0x10de, deviceId: 0x1380, description: "NVIDIA GeForce GTX 750 Ti" },
          webgl: { maxSamples: 8 },
          webgpu: null
        },
        media: {
          videoDecoders: [
            { profile: "h264", maxResolution: "4096x4096", portrait: false },
            { profile: "hevcMain10", maxResolution: "8192x8192", portrait: false }
          ],
          videoEncoders: []
        }
      }),
      "hevcDecoder"
    ],
    ["an odd number of threads", withDevice({ hardware: { ...device.hardware, concurrency: 7 } }), "threads"],
    ["4096 threads", withDevice({ hardware: { ...device.hardware, concurrency: 4096 } }), "threads"],
    [
      "an RTX 4060 with 2 GB of memory",
      withDevice({
        hardware: { ...device.hardware, deviceMemory: 2 },
        graphics: {
          ...device.graphics,
          gpu: { vendorId: 0x10de, deviceId: 0x2882, description: "NVIDIA GeForce RTX 4060" }
        }
      }),
      "memory"
    ],
    [
      "an AV1 decoder on a Pascal GPU",
      withDevice({
        graphics: {
          gpu: { vendorId: 0x10de, deviceId: 0x1c03, description: "NVIDIA GeForce GTX 1060 6GB" },
          webgl: { maxSamples: 8 },
          webgpu: null
        },
        media: {
          videoDecoders: [
            { profile: "h264", maxResolution: "4096x4096", portrait: false },
            { profile: "av1Main", maxResolution: "8192x8192", portrait: false }
          ],
          videoEncoders: []
        }
      }),
      "av1Decoder"
    ],
    ["a display no common panel gives", withDisplay({ width: 1600, availableWidth: 1600 }), "panel"],
    ["a display scale Windows does not offer", withDisplay({ devicePixelRatio: 1.3 }), "panel"],
    ["text scaling", withDisplay({ textScale: 1.25 }), "panel"],
    [
      "a normal window past the work area's bottom",
      withDevice({
        window: { state: "normal", bookmarksBar: false, x: 125, y: 125, width: 1250, height: 950 }
      }),
      "windowInWorkArea"
    ],
    [
      "a normal window above the work area",
      withDevice({
        window: { state: "normal", bookmarksBar: false, x: 125, y: -10, width: 1250, height: 875 }
      }),
      "windowInWorkArea"
    ],
    ["a Windows device with a Linux desktop", withDevice({ linuxDesktop: ubuntuWayland }), "linuxDesktop"],
    ["Linux on ARM", withLinux({ operatingSystem: { ...linux, architecture: "arm" } }), "linuxArchitecture"],
    [
      "a work area under Wayland",
      withLinux({
        display: { ...linuxDevice.display, availableHeight: 1040 },
        window: { state: "normal", bookmarksBar: false, x: 0, y: 0, width: 945, height: 1020 }
      }),
      "linuxWorkArea"
    ],
    [
      "a hardware decoder on Linux",
      withLinux({ media: { videoDecoders: device.media.videoDecoders, videoEncoders: [] } }),
      "linuxMedia"
    ],
    [
      "a hardware encoder on Linux",
      withLinux({
        media: {
          videoDecoders: [],
          videoEncoders: [{ profile: "h264High", maxWidth: 4096, maxHeight: 2304, maxFramerate: 60 }]
        }
      }),
      "linuxMedia"
    ],
    ["Windows' audio period on Linux", withLinux({ audio: device.audio }), "linuxAudio"],
    ["an extra family on Linux", withLinux({ fonts: { extraFamilies: ["Arial"] } }), "linuxFonts"],
    [
      "a Windows driver's description on Linux",
      withLinux({
        graphics: {
          ...linuxDevice.graphics,
          gpu: { ...linuxDevice.graphics.gpu, description: "Intel(R) UHD Graphics 620" }
        }
      }),
      "gpuDescription"
    ],
    [
      "NVIDIA's Windows description on Linux",
      withLinuxX11({
        graphics: { ...linuxX11.graphics, gpu: { ...linuxX11.graphics.gpu, description: "NVIDIA GeForce RTX 3060" } }
      }),
      "gpuDescription"
    ],
    [
      "a scale GNOME does not offer",
      withLinux({
        display: {
          ...linuxDevice.display,
          width: 1477,
          height: 831,
          availableWidth: 1477,
          availableHeight: 831,
          devicePixelRatio: 1.3
        },
        window: { state: "normal", bookmarksBar: false, x: 0, y: 0, width: 738, height: 811 }
      }),
      "panel"
    ],
    ["a Linux device without its desktop", { ...linuxEntry, device: withoutDesktop }, "linuxDesktop"],
    [
      "a Wayland window away from 0,0",
      withLinux({ window: { state: "normal", bookmarksBar: false, x: 100, y: 10, width: 945, height: 1060 } }),
      "linuxWindow"
    ],
    [
      "a maximized window under Wayland without the compositor's work area",
      withLinux({ window: maximized }),
      "linuxWindow"
    ],
    [
      "a maximized window under X11 at a scale of 2",
      withLinuxX11({
        display: { ...linuxX11.display, devicePixelRatio: 2 },
        window: maximized
      }),
      "linuxWindow"
    ],
    [
      "a maximized window in a compositor's work area no taller than Chrome's toolbars",
      withLinux({
        window: maximized,
        linuxDesktop: { ...ubuntuWayland, waylandWorkArea: { width: 1854, height: 87 } }
      }),
      "linuxWindow"
    ],
    [
      "a maximized window in an X11 work area no taller than Chrome's toolbars",
      withLinuxX11({
        display: { ...linuxX11.display, availableHeight: 87 },
        window: maximized
      }),
      "linuxWindow"
    ],
    [
      "the bookmarks bar on Linux",
      withLinux({ window: { state: "normal", bookmarksBar: true, x: 0, y: 0, width: 945, height: 1060 } }),
      "linuxWindow"
    ],
    [
      "a WebGPU adapter on Intel's Gen 9",
      withLinux({ graphics: { ...linuxDevice.graphics, webgpu: adapter } }),
      "linuxWebgpu"
    ],
    [
      "a WebGPU adapter on NVIDIA under X11",
      withLinuxX11({ graphics: { ...linuxX11.graphics, webgpu: adapter } }),
      "linuxWebgpu"
    ],
    [
      "a WebGPU adapter on AMD",
      withLinux({
        graphics: {
          gpu: { vendorId: 0x1002, deviceId: 0x1638, description: "AMD Radeon Graphics (radeonsi renoir ACO)" },
          webgl: { maxSamples: 8 },
          webgpu: adapter
        }
      }),
      "linuxWebgpu"
    ],
    [
      "a WebGPU adapter on NVIDIA's Kepler under Wayland",
      withLinux({
        graphics: {
          gpu: { vendorId: 0x10de, deviceId: 0x128b, description: "NVIDIA GeForce GT 710/PCIe/SSE2" },
          webgl: { maxSamples: 8 },
          webgpu: adapter
        }
      }),
      "linuxWebgpu"
    ],
    [
      "1366x768 at 200%, which leaves GNOME too small a logical area",
      withLinux({
        display: {
          ...linuxDevice.display,
          width: 683,
          height: 384,
          availableWidth: 683,
          availableHeight: 384,
          devicePixelRatio: 2
        },
        window: { state: "normal", bookmarksBar: false, x: 0, y: 0, width: 663, height: 364 }
      }),
      "panel"
    ],
    [
      "a Windows monitor named longer than its EDID holds",
      withDisplay({ label: "DELL S2721DGFX", isInternal: false }),
      "windowsScreen"
    ],
    [
      "no audio output on Linux, with Chrome's substitute",
      withLinux({
        mediaDevices: { ...linuxDevice.mediaDevices, audioOutput: false },
        audio: { ...linuxDevice.audio, sampleRate: 44100, periodFrames: 441 }
      }),
      "linuxAudio"
    ],
    [
      "1920x1080 at 175% under Wayland, which 175% does not divide",
      withLinux({
        display: {
          ...linuxDevice.display,
          width: 1098,
          height: 618,
          availableWidth: 1098,
          availableHeight: 618,
          devicePixelRatio: 1.75
        },
        window: { state: "normal", bookmarksBar: false, x: 0, y: 0, width: 1050, height: 598 }
      }),
      "panel"
    ],
    [
      "a built-in screen under Wayland",
      withLinux({ display: { ...linuxDevice.display, label: "Built-in display", isInternal: true } }),
      "linuxScreen"
    ],
    [
      "a built-in screen under X11 named as a monitor",
      withLinuxX11({ display: { ...linuxX11.display, label: "DELL P2419H", isInternal: true } }),
      "linuxScreen"
    ],
    [
      "an unnamed built-in screen under X11",
      withLinuxX11({ display: { ...linuxX11.display, isInternal: true } }),
      "linuxScreen"
    ],
    [
      "a monitor under X11 named one character longer than its EDID holds",
      withLinuxX11({ display: { ...linuxX11.display, label: "DELL S2721DGFX" } }),
      "linuxScreen"
    ],
    [
      "a monitor under X11 named as GNOME names it",
      withLinuxX11({ display: { ...linuxX11.display, label: "Samsung Electric Company 27\"" } }),
      "linuxScreen"
    ],
    [
      "a compositor's work area wider than the screen",
      withLinux({ linuxDesktop: { ...ubuntuWayland, waylandWorkArea: { width: 1921, height: 1048 } } }),
      "linuxWorkArea"
    ],
    [
      "a compositor's work area taller than the screen",
      withLinux({ linuxDesktop: { ...ubuntuWayland, waylandWorkArea: { width: 1854, height: 1081 } } }),
      "linuxWorkArea"
    ],
    [
      "a compositor's work area under X11",
      withLinuxX11({
        linuxDesktop: { ...linuxX11.linuxDesktop!, waylandWorkArea: { width: 1854, height: 1048 } }
      }),
      "linuxWorkArea"
    ],
    [
      "an X11 work area reaching past the screen",
      withLinuxX11({
        display: { ...linuxX11.display, availableLeft: 66 },
        window: { state: "normal", bookmarksBar: false, x: 76, y: 10, width: 945, height: 1020 }
      }),
      "linuxWorkArea"
    ],
    [
      "an X11 work area reaching below the screen",
      withLinuxX11({
        display: { ...linuxX11.display, availableTop: 48 },
        window: { state: "normal", bookmarksBar: false, x: 10, y: 58, width: 945, height: 1020 }
      }),
      "linuxWorkArea"
    ],
    [
      "a frame with sides of odd width",
      withLinux({ linuxDesktop: { ...ubuntuWayland, frame: { width: 21, height: 110 } } }),
      "linuxWindow"
    ],
    [
      "a frame without sides",
      withLinux({ linuxDesktop: { ...ubuntuWayland, frame: { width: 0, height: 110 } } }),
      "linuxWindow"
    ],
    [
      "a frame shorter than Chrome's below the page",
      withLinux({ linuxDesktop: { ...ubuntuWayland, frame: { width: 20, height: 12 } } }),
      "linuxWindow"
    ],
    [
      "a window with no room for the page inside its frame",
      withLinux({ window: { state: "normal", bookmarksBar: false, x: 0, y: 0, width: 20, height: 1060 } }),
      "linuxWindow"
    ],
    [
      "a window no taller than its frame",
      withLinux({ window: { state: "normal", bookmarksBar: false, x: 0, y: 0, width: 945, height: 110 } }),
      "linuxWindow"
    ],
    [
      "a Linux window as far past the work area as Windows' invisible border",
      withLinuxX11({ window: { state: "normal", bookmarksBar: false, x: 983, y: 10, width: 945, height: 1020 } }),
      "windowInWorkArea"
    ]
  ])("breaks one rule with %s", (_case, subject, rule) => {
    assert.deepStrictEqual(broken(subject), [rule])
  })

  it("breaks the window rule and the panel rule with X11 at 125%", () => {
    const scaled = withLinuxX11({
      display: {
        ...linuxX11.display,
        width: 1536,
        height: 864,
        availableWidth: 1536,
        availableHeight: 824,
        devicePixelRatio: 1.25
      },
      window: { state: "normal", bookmarksBar: false, x: 10, y: 10, width: 768, height: 804 }
    })
    assert.deepStrictEqual(broken(scaled), ["linuxWindow", "panel"])
  })

  it.each<readonly [string, Entry]>([
    [
      "Windows 10 with a 40-pixel taskbar",
      withWindows10({})
    ],
    [
      "Windows 10 with small taskbar buttons",
      withWindows10({ display: { ...device.display, availableHeight: 834 } })
    ],
    [
      "Windows 10 with its taskbar at the top",
      withWindows10({
        display: { ...device.display, availableHeight: 824, availableTop: 40 }
      })
    ],
    [
      "Windows 10 with its taskbar at the left",
      withWindows10({
        display: { ...device.display, availableHeight: 864, availableWidth: 1474, availableLeft: 62 }
      })
    ],
    ["Windows 11 with its taskbar hidden", withDisplay({ availableHeight: 864 })],
    ["HDR", withDisplay({ highDynamicRange: true, colorDepth: 30, pixelDepth: 30, colorGamut: "p3" })],
    [
      "no audio output, with Chrome's substitute",
      withDevice({
        mediaDevices: { ...device.mediaDevices, audioOutput: false },
        audio: { ...device.audio, sampleRate: 44100, periodFrames: 441 }
      })
    ],
    [
      "a 2560x1600 panel at 150%",
      withDisplay({ width: 1707, height: 1067, availableWidth: 1707, availableHeight: 1019, devicePixelRatio: 1.5 })
    ],
    [
      "a normal window whose invisible borders reach past the work area",
      withDevice({
        window: { state: "normal", bookmarksBar: false, x: -10, y: 0, width: 1940, height: 1030 }
      })
    ],
    ["no WebGPU adapter", withDevice({ graphics: { ...device.graphics, webgpu: null } })],
    [
      "texture-compression-unaligned on Windows 11",
      withDevice({
        graphics: {
          ...device.graphics,
          webgpu: { subgroupMinSize: 8, subgroupMaxSize: 16, optionalFeatures: ["texture-compression-unaligned"] }
        }
      })
    ],
    [
      "an adapter without subgroups",
      withDevice({
        graphics: { ...device.graphics, webgpu: { subgroupMinSize: 0, subgroupMaxSize: 0, optionalFeatures: [] } }
      })
    ],
    [
      "an AV1 decoder on Intel Gen 12 LP",
      withDevice({
        media: {
          videoDecoders: [
            { profile: "h264", maxResolution: "4096x4096", portrait: false },
            { profile: "av1Main", maxResolution: "16384x16384", portrait: false }
          ],
          videoEncoders: []
        }
      })
    ],
    [
      "a Pascal GPU with the features it reports",
      withDevice({
        graphics: {
          gpu: { vendorId: 0x10de, deviceId: 0x1c03, description: "NVIDIA GeForce GTX 1060 6GB" },
          webgl: { maxSamples: 8 },
          webgpu: {
            subgroupMinSize: 32,
            subgroupMaxSize: 32,
            optionalFeatures: ["timestamp-query", "subgroups", "bgra8unorm-storage", "texture-formats-tier2"]
          }
        }
      })
    ],
    [
      "HoloLens MDL2 Assets as an extra family on Windows 11",
      withDevice({ fonts: { extraFamilies: ["HoloLens MDL2 Assets"] } })
    ],
    [
      "an H.264 decoder whose probe found 1920x1080",
      withDevice({
        media: { videoDecoders: [{ profile: "h264", maxResolution: "1920x1080", portrait: false }], videoEncoders: [] }
      })
    ],
    [
      "32-bit Windows 10",
      withWindows10({ operatingSystem: { ...onWindows10, bitness: "32", wow64: false } })
    ],
    [
      "an H.264 decoder of 1920x1088",
      withDevice({
        media: { videoDecoders: [{ profile: "h264", maxResolution: "1920x1088", portrait: false }], videoEncoders: [] }
      })
    ],
    [
      "16 threads with a Ryzen 5000's integrated GPU",
      withDevice({
        hardware: { ...device.hardware, concurrency: 16 },
        graphics: {
          ...device.graphics,
          gpu: { vendorId: 0x1002, deviceId: 0x1638, description: "AMD Radeon(TM) Graphics" },
          webgpu: null
        }
      })
    ],
    [
      "a 1920x1080 panel at 175%, rounded up as Chrome does",
      withDisplay({ width: 1098, height: 618, availableWidth: 1098, availableHeight: 570, devicePixelRatio: 1.75 })
    ],
    [
      "an AV1 decoder on Rembrandt's integrated GPU",
      withDevice({
        graphics: {
          ...device.graphics,
          gpu: { vendorId: 0x1002, deviceId: 0x1681, description: "AMD Radeon(TM) Graphics" },
          webgpu: null
        },
        media: {
          videoDecoders: [
            { profile: "h264", maxResolution: "4096x4096", portrait: false },
            { profile: "av1Main", maxResolution: "8192x8192", portrait: false }
          ],
          videoEncoders: []
        }
      })
    ],
    [
      "an RTX 2050, which is Ampere",
      withGpu({ vendorId: 0x10de, deviceId: 0x25a9, description: "NVIDIA GeForce RTX 2050" })
    ],
    [
      "an HEVC decoder on a GTX 960, a GM206",
      withDevice({
        graphics: {
          gpu: { vendorId: 0x10de, deviceId: 0x1401, description: "NVIDIA GeForce GTX 960" },
          webgl: { maxSamples: 8 },
          webgpu: null
        },
        media: {
          videoDecoders: [
            { profile: "h264", maxResolution: "4096x4096", portrait: false },
            { profile: "hevcMain", maxResolution: "4096x4096", portrait: false }
          ],
          videoEncoders: []
        }
      })
    ],
    [
      "24 threads with Intel Gen 12 LP graphics, as a Core i9-12900K has",
      withDevice({ hardware: { ...device.hardware, concurrency: 24 } })
    ],
    [
      "an Intel laptop with 4 GB of memory",
      withDevice({ hardware: { ...device.hardware, deviceMemory: 4 } })
    ],
    [
      "Intel Gen 9 without subgroups",
      withDevice({
        graphics: {
          gpu: { vendorId: 0x8086, deviceId: 0x5917, description: "Intel(R) UHD Graphics 620" },
          webgl: { maxSamples: 8 },
          webgpu: { subgroupMinSize: 8, subgroupMaxSize: 16, optionalFeatures: ["timestamp-query"] }
        }
      })
    ],
    [
      "extra families Windows lacks, such as Office's",
      withDevice({ fonts: { extraFamilies: ["Bauhaus 93", "Century Gothic"] } })
    ],
    [
      "Cascadia Code as an extra family on Windows 10",
      withWindows10({
        fonts: { extraFamilies: ["Cascadia Code"] }
      })
    ],
    ["an NVIDIA GPU", withGpu({ vendorId: 0x10de, deviceId: 0x2882, description: "NVIDIA GeForce RTX 4060" })],
    [
      "an AMD GPU named only Radeon",
      withGpu({ vendorId: 0x1002, deviceId: 0x67df, description: "Radeon RX 580 Series" })
    ],
    ["an AMD GPU", withGpu({ vendorId: 0x1002, deviceId: 0x1638, description: "AMD Radeon(TM) Graphics" })],
    [
      "a Linux laptop under Wayland at 125%",
      withLinux({
        display: {
          ...linuxDevice.display,
          width: 1536,
          height: 864,
          availableWidth: 1536,
          availableHeight: 864,
          devicePixelRatio: 1.25
        },
        window: { state: "normal", bookmarksBar: false, x: 0, y: 0, width: 1050, height: 844 }
      })
    ],
    [
      "Ubuntu's GNOME on Xorg, with its top bar and dock",
      withLinuxX11({
        display: {
          ...linuxX11.display,
          availableWidth: 1854,
          availableHeight: 1048,
          availableLeft: 66,
          availableTop: 32
        },
        window: { state: "normal", bookmarksBar: false, x: 76, y: 42, width: 912, height: 1028 },
        // Chrome takes Yaru's selection colors otherwise under X11 than under Wayland.
        linuxDesktop: {
          displayServer: "x11",
          fontSet: "ubuntu-24.04",
          systemUiFamily: "Ubuntu Sans",
          frame: { width: 44, height: 131 },
          selection: { background: "#e95420", foreground: "#ffffff" },
          keyboardLayout: "us"
        }
      })
    ],
    [
      "a budget laptop with Linux Mint at 1366x768",
      withLinuxX11({
        hardware: { concurrency: 4, deviceMemory: 8, cpuPerformance: 2 },
        display: { ...linuxX11.display, width: 1366, height: 768, availableWidth: 1366, availableHeight: 728 },
        window: { state: "normal", bookmarksBar: false, x: 10, y: 10, width: 1050, height: 708 },
        graphics: {
          gpu: { vendorId: 0x8086, deviceId: 0x5916, description: "Mesa Intel(R) HD Graphics 620 (KBL GT2)" },
          webgl: { maxSamples: 16 },
          webgpu: null
        }
      })
    ],
    [
      "a WebGPU adapter on Intel's Gen 12 under Wayland",
      withLinux({
        graphics: {
          gpu: { vendorId: 0x8086, deviceId: 0x9a49, description: "Mesa Intel(R) Iris(R) Xe Graphics (TGL GT2)" },
          webgl: { maxSamples: 16 },
          webgpu: adapter
        }
      })
    ],
    [
      "a WebGPU adapter on NVIDIA under Wayland",
      withLinux({
        graphics: {
          gpu: { vendorId: 0x10de, deviceId: 0x2882, description: "NVIDIA GeForce RTX 4060/PCIe/SSE2" },
          webgl: { maxSamples: 8 },
          webgpu: adapter
        }
      })
    ],
    [
      "1920x1080 at 150% under Wayland",
      withLinux({
        display: {
          ...linuxDevice.display,
          width: 1280,
          height: 720,
          availableWidth: 1280,
          availableHeight: 720,
          devicePixelRatio: 1.5
        },
        window: { state: "normal", bookmarksBar: false, x: 0, y: 0, width: 1050, height: 700 }
      })
    ],
    [
      "a 3840x2160 panel at 200% under X11",
      withLinuxX11({ display: { ...linuxX11.display, devicePixelRatio: 2 } })
    ],
    [
      "a frame exactly as tall as Chrome's below the page",
      withLinux({ linuxDesktop: { ...ubuntuWayland, frame: { width: 20, height: 13 } } })
    ],
    [
      "texture-compression-unaligned on Linux, whose platform version is no Windows release",
      withLinux({
        graphics: {
          gpu: { vendorId: 0x10de, deviceId: 0x1c03, description: "NVIDIA GeForce GTX 1060 6GB/PCIe/SSE2" },
          webgl: { maxSamples: 8 },
          webgpu: { ...adapter, optionalFeatures: ["texture-compression-unaligned"] }
        }
      })
    ],
    [
      "shader-f16 on a Pascal GPU under Wayland, which Windows' shares do not judge",
      withLinux({
        graphics: {
          gpu: { vendorId: 0x10de, deviceId: 0x1c03, description: "NVIDIA GeForce GTX 1060 6GB/PCIe/SSE2" },
          webgl: { maxSamples: 8 },
          webgpu: { ...adapter, optionalFeatures: ["shader-f16"] }
        }
      })
    ],
    [
      "an AMD GPU on Linux",
      withLinux({
        graphics: {
          gpu: { vendorId: 0x1002, deviceId: 0x1638, description: "AMD Radeon Graphics (radeonsi renoir ACO)" },
          webgl: { maxSamples: 8 },
          webgpu: null
        }
      })
    ]
  ])("passes %s", (_case, subject) => {
    assert.deepStrictEqual(check(subject), [])
  })

  it("lets an entry break a plausibility rule with its reason", () => {
    const unusual = withDisplay({ width: 1600, availableWidth: 1600 })
    assert.deepStrictEqual(check({ ...unusual, exemptions: [{ rule: "panel", reason: "a test fixture" }] }), [])
  })

  it("reports an exemption from a rule the device keeps", () => {
    assert.deepStrictEqual(check({ ...entry, exemptions: [{ rule: "panel", reason: "a test fixture" }] }), [
      { rule: "panel", message: "exempt from a rule the device keeps" }
    ])
  })

  it("allows no exemption from a hard rule", () => {
    const exempt = { ...entry, exemptions: [{ rule: "taskbar", reason: "a test fixture" }] }
    assert.isFalse(Schema.is(EntrySchema)(exempt))
  })
})

describe("complete", () => {
  const fieldTrials = { unloadBucket: 37, unloadRolloutPercent: 80 }
  it("adds the font pack and voices of the Session's language, the color scheme and the field-trial groups", () => {
    const persona = complete(device, "ja-JP", "dark", fieldTrials)
    assert.isDefined(persona)
    const { fonts, speech, preferences, fieldTrials: groups, ...rest } = persona
    assert.deepStrictEqual(fonts, { packs: ["japanese"], extraFamilies: device.fonts.extraFamilies })
    assert.strictEqual(speech.voices[0]?.name, "Microsoft Ayumi - Japanese (Japan)")
    assert.deepStrictEqual(preferences, { ...device.preferences, colorScheme: "dark" })
    assert.deepStrictEqual(groups, fieldTrials)
    const { fonts: _fonts, preferences: _preferences, ...deviceRest } = device
    assert.deepStrictEqual(rest, deviceRest)
  })

  it("makes no Persona for a string that is not a language tag", () => {
    assert.isUndefined(complete(device, "x-foo", "light", fieldTrials))
    assert.isUndefined(complete(linuxDevice, "x-foo", "light", fieldTrials))
  })

  it("gives a Linux device no font pack and no voice, and its user the light color scheme", () => {
    const persona = complete(linuxDevice, "ja-JP", "dark", fieldTrials)
    assert.isDefined(persona)
    const { fonts, speech, preferences, fieldTrials: groups, ...rest } = persona
    assert.deepStrictEqual(fonts, { packs: [], extraFamilies: [] })
    assert.deepStrictEqual(speech, { voices: [] })
    assert.deepStrictEqual(preferences, { ...linuxDevice.preferences, colorScheme: "light" })
    assert.deepStrictEqual(groups, fieldTrials)
    const { fonts: _fonts, preferences: _preferences, ...deviceRest } = linuxDevice
    assert.deepStrictEqual(rest, deviceRest)
  })

  it.effect("gives a Persona the contract accepts for the running browser", () =>
    Effect.gen(function*() {
      for (const language of ["en-US", "de-LU", "zh-TW", "fa-IR", "nb-NO"]) {
        for (const subject of [device, linuxDevice, linuxX11]) {
          const persona = yield* decodePersona(complete(subject, language, "dark", fieldTrials), version)
          assert.strictEqual(persona.id, subject.id)
        }
      }
    }))
})

describe("gpuArchitecture", () => {
  it.each<readonly [number, number, string]>([
    [0x8086, 0x9a49, "gen-12lp"],
    [0x8086, 0x4688, "gen-12lp"],
    [0x8086, 0x5917, "gen-9"],
    [0x8086, 0x7d55, "xe-lpg"],
    [0x10de, 0x2504, "ampere"],
    [0x10de, 0x2882, "lovelace"],
    [0x1002, 0x73ff, "rdna-2"],
    [0x1002, 0x15bf, "rdna-3"],
    [0x1002, 0x1638, "gcn-5"],
    [0x4d4f4351, 0x36334330, "adreno-7xx"]
  ])("names the architecture of %i:%i as WebGPU reports it", (vendorId, deviceId, architecture) => {
    assert.strictEqual(gpuArchitecture(vendorId, deviceId), architecture)
  })

  it("names none for a GPU Dawn does not know", () => {
    assert.isUndefined(gpuArchitecture(0x8086, 0x0001))
    assert.isUndefined(gpuArchitecture(0x1234, 0x9a49))
  })
})

describe("uncovered", () => {
  it("names each part of the device that no source covers", () => {
    const partly: Entry = {
      ...entry,
      sources: [
        {
          kind: "judged",
          covers: ["operatingSystem", "hardware", "display", "input", "window", "preferences", "fonts", "audio"],
          reason: "a test fixture"
        },
        {
          kind: "documented",
          covers: ["graphics.gpu", "graphics.webgl", "graphics.webgpu", "mediaDevices"],
          reference: "https://example.com/specifications"
        }
      ]
    }
    // A source for the display's size vouches for nothing of the monitor's name.
    assert.deepStrictEqual(uncovered(partly), ["display.identity", "media"])
    assert.deepStrictEqual(uncovered(entry), [])
  })

  it("names a Linux device's desktop, which only a Linux device has, when no source covers it", () => {
    const [first, ...rest] = devicePartNames.filter((part) => part !== "linuxDesktop")
    const parts = [first!, ...rest] as const
    const desktopUncovered = (subject: Entry): Entry => ({
      ...subject,
      sources: [
        { kind: "judged", covers: parts, reason: "a test fixture" },
        { kind: "documented", covers: ["graphics.gpu"], reference: "https://example.com/specifications" }
      ]
    })
    assert.deepStrictEqual(uncovered(desktopUncovered(linuxEntry)), ["linuxDesktop"])
    assert.deepStrictEqual(uncovered(desktopUncovered(entry)), [])
    assert.deepStrictEqual(uncovered(linuxEntry), [])
  })
})

const documented = (reference: string) => ({
  ...entry,
  sources: [{ kind: "documented", covers: devicePartNames, reference }]
})

describe("gpuIdentityDocumented", () => {
  it("requires a document or a capture for the GPU's identity", () => {
    assert.isTrue(gpuIdentityDocumented(entry))
    assert.isTrue(
      gpuIdentityDocumented({
        ...entry,
        sources: [
          { kind: "judged", covers: devicePartNames, reason: "a test fixture" },
          { kind: "measured", covers: ["graphics.gpu"], capture: "Chrome's GPU report on the device" }
        ]
      })
    )
    assert.isFalse(
      gpuIdentityDocumented({
        ...entry,
        sources: [{ kind: "judged", covers: devicePartNames, reason: "a test fixture" }]
      })
    )
  })
})

describe("graphicsFromOneCapture", () => {
  const judged = { kind: "judged", covers: devicePartNames, reason: "a test fixture" } as const

  it("allows the measured graphics values of one capture", () => {
    assert.isTrue(graphicsFromOneCapture(entry))
    assert.isTrue(
      graphicsFromOneCapture({
        ...entry,
        sources: [judged, {
          kind: "measured",
          covers: ["graphics.gpu", "graphics.webgl", "graphics.webgpu"],
          capture: "one laptop's GPU report"
        }]
      })
    )
  })

  it("allows several sources that name the same capture", () => {
    assert.isTrue(
      graphicsFromOneCapture({
        ...entry,
        sources: [
          judged,
          { kind: "measured", covers: ["graphics.webgl"], capture: "one laptop's GPU report" },
          { kind: "measured", covers: ["graphics.webgpu"], capture: "one laptop's GPU report" }
        ]
      })
    )
  })

  it("refuses measured graphics values from two captures", () => {
    assert.isFalse(
      graphicsFromOneCapture({
        ...entry,
        sources: [
          judged,
          { kind: "measured", covers: ["graphics.gpu", "graphics.webgl"], capture: "one laptop's GPU report" },
          { kind: "measured", covers: ["graphics.webgpu"], capture: "another laptop's GPU report" }
        ]
      })
    )
  })
})

describe("Source", () => {
  it("takes only a public link as a document's reference", () => {
    assert.isTrue(Schema.is(EntrySchema)(documented("https://example.com/specifications")))
    assert.isFalse(Schema.is(EntrySchema)(documented("notes/findings.md")))
  })
})

const json = (subject: unknown) => JSON.stringify(subject)

layer(NodeServices.layer, { excludeTestServices: true })("load", (it) => {
  const libraryWith = Effect.fn(function*(files: Record<string, string>) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped()
    for (const [name, text] of Object.entries(files)) yield* fs.writeFileString(path.join(directory, name), text)
    return directory
  })
  const second = withDevice({ id: "a-desktop" })
  const { label: _label, ...unnamedDisplay } = device.display
  const { isInternal: _isInternal, ...unflaggedDisplay } = device.display

  it.effect("reads every entry, in the order of their file names, and ignores other files", () =>
    Effect.gen(function*() {
      const directory = yield* libraryWith({
        "test-laptop.json": json(entry),
        "a-desktop.json": json(second),
        "README.md": "not an entry"
      })
      const entries = yield* load(directory, version)
      assert.deepStrictEqual(entries.map((loaded) => loaded.device.id), ["a-desktop", "test-laptop"])
    }))

  it.effect.each<readonly [string, Record<string, string>, string]>([
    ["named after another id", { "other.json": json(entry) }, "not named after its device's id"],
    [
      "for another browser version",
      { "test-laptop.json": json(withDevice({ browserVersion: "156.0.7000.0" })) },
      "for Chrome 156.0.7000.0, not 156.0.8078.80"
    ],
    [
      "with a part no source covers",
      {
        "test-laptop.json": json({
          ...entry,
          sources: [{ kind: "judged", covers: ["hardware"], reason: "a test fixture" }]
        })
      },
      "no source covers operatingSystem"
    ],
    [
      "leaving out its screen's label",
      { "test-laptop.json": json(withDevice({ display: unnamedDisplay })) },
      "states its screen's label and whether it is built in"
    ],
    [
      "leaving out whether its screen is built in",
      { "test-laptop.json": json(withDevice({ display: unflaggedDisplay })) },
      "states its screen's label and whether it is built in"
    ],
    ["breaking a rule", { "test-laptop.json": json(withGpu({ deviceId: 0x19a49 })) }, "gpuDeviceId:"],
    [
      "presenting Windows 10, though it breaks no rule",
      { "test-laptop.json": json(withWindows10({})) },
      "Windows 11 only"
    ],
    [
      "whose measured graphics come from two captures",
      {
        "test-laptop.json": json({
          ...entry,
          sources: [
            ...entry.sources,
            { kind: "measured", covers: ["graphics.webgl"], capture: "one laptop's GPU report" },
            { kind: "measured", covers: ["graphics.webgpu"], capture: "another laptop's GPU report" }
          ]
        })
      },
      "more than one capture"
    ],
    ["without its commonness", { "test-laptop.json": json({ ...entry, commonness: undefined }) }, "commonness"],
    [
      "whose GPU identity only judgment covers",
      {
        "test-laptop.json": json({
          ...entry,
          sources: [{ kind: "judged", covers: devicePartNames, reason: "a test fixture" }]
        })
      },
      "only judgment covers graphics.gpu"
    ],
    ["with a key the schema lacks", { "test-laptop.json": json({ ...entry, note: "extra" }) }, "note"],
    ["that is not JSON", { "test-laptop.json": "{" }, "JSON"]
  ])("refuses an entry %s", ([_case, files, reason]) =>
    Effect.gen(function*() {
      const directory = yield* libraryWith(files)
      const error = yield* Effect.flip(load(directory, version))
      assert.strictEqual(error._tag, "PersonaLibraryError")
      // Where the decoder refused the entry, its words, which can quote the file, are apart from the reason.
      assert.include(error.content ?? error.reason, reason)
      if (error.content !== undefined) assert.strictEqual(error.reason, "this release cannot read it")
    }))

  it.effect("names a misnamed entry's file, and leaves its device's id out of the reason", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(load(yield* libraryWith({ "other.json": json(entry) }), version))
      assert.strictEqual(error.entry, "other.json")
      assert.strictEqual(error.reason, "the file is not named after its device's id")
      assert.notInclude(error.reason, device.id)
    }))

  it.effect("finds a device to probe the browser with, and fails for an empty library", () =>
    Effect.gen(function*() {
      const found = yield* anyDevice(yield* libraryWith({ "test-laptop.json": json(entry) }))
      assert.strictEqual(found.id, device.id)
      const error = yield* Effect.flip(anyDevice(yield* libraryWith({ "README.md": "not an entry" })))
      assert.strictEqual(error._tag, "PersonaLibraryError")
      assert.include(error.reason, "no entries")
    }))

  it.effect("fails without its directory", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(load("/nonexistent/personas", version))
      assert.strictEqual(error.entry, "/nonexistent/personas")
    }))
})
