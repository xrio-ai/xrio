// SPDX-License-Identifier: AGPL-3.0-only
import type { Persona } from "@xrio/contract"

/** A Windows device's Persona, for the tests that send one to a stand-in browser, which reads none of it. */
export const persona: Persona = {
  schemaVersion: 1,
  id: "context-test",
  browserVersion: "156.0.8078.80",
  operatingSystem: { name: "windows", platformVersion: "19.0.0", architecture: "x86", bitness: "64", wow64: false },
  hardware: { concurrency: 8, deviceMemory: 8 },
  display: {
    width: 1920,
    height: 1080,
    availableWidth: 1920,
    availableHeight: 1040,
    colorDepth: 24,
    pixelDepth: 24,
    devicePixelRatio: 1,
    availableLeft: 0,
    availableTop: 0,
    colorGamut: "srgb",
    highDynamicRange: false
  },
  input: { maxTouchPoints: 0, pointer: "fine", hover: true },
  window: { state: "maximized", bookmarksBar: false },
  preferences: { colorScheme: "light", reducedMotion: false, reducedTransparency: false },
  fonts: { packs: ["japanese"], extraFamilies: ["Century Gothic", "MingLiU_HKSCS-ExtB"] },
  graphics: {
    gpu: { vendorId: 0x8086, deviceId: 0x4688, description: "Intel(R) UHD Graphics" },
    webgl: { maxSamples: 8 },
    webgpu: {
      subgroupMinSize: 8,
      subgroupMaxSize: 16,
      optionalFeatures: [
        "timestamp-query",
        "shader-f16",
        "subgroups",
        "subgroup-size-control",
        "bgra8unorm-storage",
        "texture-formats-tier2"
      ]
    }
  },
  audio: {
    sampleRate: 48000,
    maxChannelCount: 2,
    periodFrames: 480,
    outputLatencyMs: { interactive: 48, balanced: 40, playback: 48 }
  },
  speech: {
    voices: [
      { name: "Microsoft David - English (United States)", lang: "en-US" },
      { name: "Microsoft Mark - English (United States)", lang: "en-US" },
      { name: "Microsoft Zira - English (United States)", lang: "en-US" }
    ]
  },
  fieldTrials: { unloadBucket: 2, unloadRolloutPercent: 80 },
  mediaDevices: { audioInput: true, videoInput: true, audioOutput: true },
  media: {
    videoDecoders: [
      { profile: "h264", maxResolution: "4096x4096", portrait: false },
      { profile: "vp9Profile0", maxResolution: "16384x16384", portrait: false },
      { profile: "vp9Profile2", maxResolution: "16384x16384", portrait: false },
      { profile: "av1Main", maxResolution: "16384x16384", portrait: false },
      { profile: "hevcMain", maxResolution: "16384x16384", portrait: false },
      { profile: "hevcMain10", maxResolution: "16384x16384", portrait: false },
      { profile: "hevcRangeExtensions", maxResolution: "16384x16384", portrait: false }
    ],
    videoEncoders: []
  }
}
