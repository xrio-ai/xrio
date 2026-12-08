// SPDX-License-Identifier: AGPL-3.0-only
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import type { BrowserContext } from "@xrio-dev/driver"
import { Effect } from "effect"
import { skipAllWithoutPersonas } from "../PersonaSkips.ts"
import { implemented } from "./implemented.ts"
import { windowsMedia } from "./Measured.ts"
import { linuxMedia } from "./MeasuredLinux.ts"
import { linuxSessionsFor, mediaSessionsFor, readEachSession, readMedia } from "./Sessions.ts"
import { decodeCodecs, decodeSizes, decodingInfoSizes, encodeCodecs, encodeModes } from "./Site.ts"

type Media = BrowserContext.SessionSettings["persona"]["media"]
type Decoder = Media["videoDecoders"][number]
type Encoder = Media["videoEncoders"][number]

// The decoder and encoder profile each probed codec string asks for.
const decoderProfiles: Readonly<Record<string, Decoder["profile"]>> = {
  // Chrome on Windows reports H.264 Baseline, Main and High together.
  "h264-baseline": "h264",
  "h264-main": "h264",
  "h264-high": "h264",
  "vp9-profile0": "vp9Profile0",
  "vp9-profile2": "vp9Profile2",
  "av1-main": "av1Main",
  "av1-main-10": "av1Main",
  "av1-high": "av1High",
  "av1-professional": "av1Professional",
  "hevc-main": "hevcMain",
  "hevc-main10": "hevcMain10",
  "hevc-rext": "hevcRangeExtensions",
  // Chrome reports HEVC Main Still Picture with HEVC Main.
  "hevc-main-still": "hevcMain"
}
const encoderProfiles: Readonly<Record<string, Encoder["profile"]>> = {
  "h264-baseline": "h264Baseline",
  "h264-main": "h264Main",
  "h264-high": "h264High",
  vp8: "vp8",
  vp9: "vp9Profile0",
  av1: "av1Main",
  hevc: "hevcMain"
}

/**
 * The smallest frame Chrome on Windows decodes in hardware: 64 pixels a side,
 * or more on NVIDIA (VP9 and AV1 128, HEVC 144) and Qualcomm (96).
 */
const minimumSide = (session: BrowserContext.SessionSettings, name: string) => {
  const { vendorId } = session.persona.graphics.gpu
  if (vendorId === 0x10de) return name.startsWith("hevc") ? 144 : name.startsWith("h264") ? 64 : 128
  return vendorId === 0x4d4f4351 ? 96 : 64
}

/**
 * Whether the GPU decodes a size: from the minimum up to its largest
 * landscape size, or to the portrait flip where that is supported, as Chrome
 * on Windows probes it.
 */
const decodesInHardware = (session: BrowserContext.SessionSettings, name: string, width: number, height: number) => {
  const decoder = session.persona.media.videoDecoders.find((candidate) => candidate.profile === decoderProfiles[name])
  if (decoder === undefined) return false
  const minimum = minimumSide(session, name)
  if (width < minimum || height < minimum) return false
  const [maxWidth = 0, maxHeight = 0] = decoder.maxResolution.split("x").map(Number)
  return (width <= maxWidth && height <= maxHeight) || (decoder.portrait && width <= maxHeight && height <= maxWidth)
}

// HEVC has no software decoder in Chrome; the other codecs do.
const decodesInSoftware = (name: string) => !name.startsWith("hevc")

const encodesInHardware = (
  media: Media,
  name: string,
  width: number,
  height: number,
  framerate: number
) =>
  media.videoEncoders.some((encoder) =>
    encoder.profile === encoderProfiles[name] && width <= encoder.maxWidth && height <= encoder.maxHeight
    && framerate <= encoder.maxFramerate
  )

/**
 * Chrome on Windows's answer for each media type: its own, except HEVC,
 * which follows the GPU's HEVC decoders, and xHE-AAC, which needs Windows 11
 * 22H2 or later.
 */
const windowsAnswers = <A>(
  measured: Readonly<Record<string, A>>,
  session: BrowserContext.SessionSettings,
  yes: A,
  no: A
) => {
  const { media, operatingSystem } = session.persona
  const has = (profile: Decoder["profile"]) => media.videoDecoders.some((decoder) => decoder.profile === profile)
  return {
    ...measured,
    "video/mp4; codecs=\"hvc1.1.6.L93.B0\"": has("hevcMain") ? yes : no,
    "video/mp4; codecs=\"hev1.1.6.L93.B0\"": has("hevcMain") ? yes : no,
    "video/mp4; codecs=\"hvc1.2.4.L153.B0\"": has("hevcMain10") ? yes : no,
    "audio/mp4; codecs=\"mp4a.40.42\"": Number(operatingSystem.platformVersion.split(".")[0]) >= 15 ? yes : no
  }
}

/**
 * The devices a window lists without permission: one blank entry for each
 * kind of device the Session has, in Chrome's order.
 */
const expectedDevices = (session: BrowserContext.SessionSettings) => {
  const { audioInput, videoInput, audioOutput } = session.persona.mediaDevices
  return [
    ...(audioInput ? ["audioinput"] : []),
    ...(videoInput ? ["videoinput"] : []),
    ...(audioOutput ? ["audiooutput"] : [])
  ].map((kind) => ({ kind, deviceId: "", groupId: "", label: "" }))
}

/**
 * What a page gets when it asks for audio alone and for video alone, without
 * permission: a kind the Session has is refused, and for one it lacks none is
 * found. The browser reports a missing device before it would ask, so a page
 * tells "no device" from "not allowed" by the error's name.
 */
const expectedUserMediaErrors = (session: BrowserContext.SessionSettings) => {
  const { audioInput, videoInput } = session.persona.mediaDevices
  return {
    audio: audioInput ? "NotAllowedError" : "NotFoundError",
    video: videoInput ? "NotAllowedError" : "NotFoundError"
  }
}

/** Reads every media Session at once, so a value that leaks from one Session into another shows. */
const readMediaSessions = readEachSession(mediaSessionsFor, readMedia)

const mediaScopes = ["page", "frame", "worker"] as const

layer(NodeServices.layer, { excludeTestServices: true })("Media", (it) => {
  skipAllWithoutPersonas()

  it.effect.skipIf(!implemented.has("mediaDevices"))(
    "every window lists one blank entry for each kind of device its Session has, and refuses capture without permission",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readMediaSessions
        for (const { session, report } of results) {
          for (const scope of ["page", "frame"] as const) {
            assert.deepStrictEqual(report[scope].devices, expectedDevices(session), `${session.persona.id} ${scope}`)
          }
          assert.deepStrictEqual(report.page.userMediaErrors, expectedUserMediaErrors(session), session.persona.id)
        }
      }).pipe(Effect.scoped)
  )

  const run = it.effect.skipIf(!implemented.has("media"))

  run(
    "a Windows Session answers every media type as Chrome on Windows, with its own HEVC and Windows release",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readMediaSessions
        for (const { session, report } of results) {
          for (const scope of mediaScopes) {
            const where = `${session.persona.id} ${scope}`
            if (scope !== "worker") {
              assert.deepStrictEqual(
                report[scope].canPlayType,
                windowsAnswers(windowsMedia.canPlayType, session, "probably", ""),
                where
              )
            }
            assert.deepStrictEqual(
              report[scope].isTypeSupported,
              windowsAnswers(windowsMedia.isTypeSupported, session, true, false),
              where
            )
          }
        }
      }).pipe(Effect.scoped)
  )

  run("every scope finds exactly its Session's hardware decoders and encoders", () =>
    Effect.gen(function*() {
      const { results } = yield* readMediaSessions
      for (const { session, report } of results) {
        const { media } = session.persona
        const decoding = Object.fromEntries(
          Object.keys(decodeCodecs).flatMap((name) =>
            decodeSizes.map(([width, height]) => [
              `${name} ${width}x${height}`,
              decodesInHardware(session, name, width, height)
            ])
          )
        )
        const encoding = Object.fromEntries(
          Object.keys(encodeCodecs).flatMap((name) =>
            encodeModes.map(([width, height, framerate]) => [
              `${name} ${width}x${height}@${framerate}`,
              encodesInHardware(media, name, width, height, framerate)
            ])
          )
        )
        for (const scope of mediaScopes) {
          assert.deepStrictEqual(report[scope].hardwareDecoding, decoding, `${session.persona.id} ${scope} decoding`)
          assert.deepStrictEqual(report[scope].hardwareEncoding, encoding, `${session.persona.id} ${scope} encoding`)
        }
      }
    }).pipe(Effect.scoped))

  run(
    "decodingInfo answers from the GPU in a window and from decode history in a worker",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readMediaSessions
        for (const { session, report } of results) {
          const { media } = session.persona
          const answers = (fromHistory: boolean) =>
            Object.fromEntries(
              Object.keys(decodeCodecs).flatMap((name) =>
                decodingInfoSizes.map(([width, height]) => {
                  const key = `${name} ${width}x${height}`
                  // HEVC is a type Chrome supports only with a decoder of its profile.
                  const typeSupported = decodesInSoftware(name)
                    || media.videoDecoders.some((decoder) => decoder.profile === decoderProfiles[name])
                  if (!typeSupported) return [key, { supported: false, smooth: false, powerEfficient: false }]
                  // A fresh Session has no decode history, which a worker answers
                  // from, and which makes every supported type smooth. A window
                  // asks the GPU, and without a software decoder, HEVC beyond
                  // the GPU's sizes is not supported, though still smooth.
                  if (fromHistory) return [key, { supported: true, smooth: true, powerEfficient: true }]
                  const hardware = decodesInHardware(session, name, width, height)
                  return [key, {
                    supported: hardware || decodesInSoftware(name),
                    smooth: true,
                    powerEfficient: hardware
                  }]
                })
              )
            )
          for (const scope of mediaScopes) {
            assert.deepStrictEqual(
              report[scope].decodingInfo,
              answers(scope === "worker"),
              `${session.persona.id} ${scope}`
            )
          }
        }
      }).pipe(Effect.scoped)
  )

  it.effect.skipIf(!implemented.has("linuxMedia"))(
    "a Linux Session lists its devices, refuses capture without permission and answers every media type as Chrome on Linux, with no hardware codec",
    () =>
      Effect.gen(function*() {
        const { results } = yield* readEachSession(linuxSessionsFor, readMedia)
        for (const { session, report } of results) {
          const devices = expectedDevices(session)
          for (const scope of ["page", "frame"] as const) {
            const where = `${session.persona.id} ${scope}`
            assert.deepStrictEqual(report[scope].devices, devices, where)
            assert.deepStrictEqual(report[scope].canPlayType, linuxMedia.window.canPlayType, where)
          }
          // Without permission, as on Windows.
          assert.deepStrictEqual(report.page.userMediaErrors, expectedUserMediaErrors(session), session.persona.id)
          for (const scope of mediaScopes) {
            const where = `${session.persona.id} ${scope}`
            assert.deepStrictEqual(report[scope].isTypeSupported, linuxMedia.window.isTypeSupported, where)
            assert.deepStrictEqual(
              report[scope].decodingInfo,
              scope === "worker" ? linuxMedia.workerDecodingInfo : linuxMedia.window.decodingInfo,
              where
            )
            assert.isFalse(Object.values(report[scope].hardwareDecoding).some(Boolean), `${where} decoding`)
            assert.isFalse(Object.values(report[scope].hardwareEncoding).some(Boolean), `${where} encoding`)
          }
        }
      }).pipe(Effect.scoped)
  )
})
