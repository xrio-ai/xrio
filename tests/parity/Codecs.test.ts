// SPDX-License-Identifier: AGPL-3.0-only
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { BrowserContext } from "@xrio-ai/driver"
import { Duration, Effect, FileSystem, Schema } from "effect"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { openPageIn } from "../SessionPage.ts"
import { browserEventBound, closeBrowser, launch } from "./Launch.ts"
import { concurrentTests } from "./Scheduling.ts"
import { listen } from "./Server.ts"
import { personasHere, skipAllUnless } from "./Skips.ts"

/**
 * One second of H.264 video, 64 by 64 pixels of pure red at 10 frames a
 * second, and AAC-LC audio, a 440 Hz tone, in an MP4, as macOS's own encoders
 * wrote it (`fixtures/h264-aac.mp4.license` gives how).
 */
const clip = fileURLToPath(new URL("fixtures/h264-aac.mp4", import.meta.url))

/** H.264's three common profiles and AAC's two, alone and together, as pages name them. */
const proprietaryTypes = [
  "video/mp4; codecs=\"avc1.42E01E\"",
  "video/mp4; codecs=\"avc1.4D401F\"",
  "video/mp4; codecs=\"avc1.64001F\"",
  "audio/mp4; codecs=\"mp4a.40.2\"",
  "audio/mp4; codecs=\"mp4a.40.5\"",
  "video/mp4; codecs=\"avc1.42E01E, mp4a.40.2\""
]

/**
 * What a page reads of H.264 and AAC: what `canPlayType`, Media Source
 * Extensions, Media Capabilities and WebCodecs answer for them, and what a
 * video element and Web Audio make of the clip at `/clip.mp4`: the size of a
 * frame the browser reports shown while it plays, and whether it reports one
 * shown, or the error; and the audio's length and loudest sample, or the
 * error's name.
 */
const readCodecs = `(async () => {
  const types = ${JSON.stringify(proprietaryTypes)}
  const settled = (promise) => promise.then((value) => value, (error) => error.name)
  const canPlayType = {}
  const isTypeSupported = {}
  const video = document.createElement("video")
  for (const type of [...types, "audio/aac"]) canPlayType[type] = video.canPlayType(type)
  for (const type of [...types, "audio/aac"]) isTypeSupported[type] = MediaSource.isTypeSupported(type)
  const decodingInfo = {
    "avc1.42E01E": await settled(navigator.mediaCapabilities.decodingInfo({
      type: "file",
      video: { contentType: types[0], width: 1280, height: 720, bitrate: 2000000, framerate: 30 }
    }).then((info) => info.supported)),
    "mp4a.40.2": await settled(navigator.mediaCapabilities.decodingInfo({
      type: "file",
      audio: { contentType: types[3], channels: "2", bitrate: 128000, samplerate: 44100 }
    }).then((info) => info.supported))
  }
  const webCodecs = {
    "avc1.42E01E": await settled(VideoDecoder.isConfigSupported({ codec: "avc1.42E01E" }).then((s) => s.supported)),
    "mp4a.40.2": await settled(AudioDecoder.isConfigSupported({
      codec: "mp4a.40.2", sampleRate: 44100, numberOfChannels: 1
    }).then((s) => s.supported))
  }
  video.muted = true
  video.src = "/clip.mp4"
  document.body.append(video)
  // A frame decoded and shown while the clip plays, with its size, as the
  // browser reports it; not its pixels, which a headless browser, Chrome for
  // Testing as Xrio Browser, reads back from a canvas or a VideoFrame as
  // black, or not at all, as often as not.
  const frame = await new Promise((resolve) => {
    video.requestVideoFrameCallback((_, metadata) =>
      resolve({ width: metadata.width, height: metadata.height, shown: metadata.presentedFrames > 0 })
    )
    video.addEventListener("error", () => resolve("error " + video.error.code + ": " + video.error.message), { once: true })
    video.play().catch((error) => resolve("not played: " + error.name))
    setTimeout(() => resolve("no frame in ten seconds"), 10000)
  })
  const bytes = await (await fetch("/clip.mp4")).arrayBuffer()
  const audio = await settled(new OfflineAudioContext(1, 1, 44100).decodeAudioData(bytes).then((buffer) => ({
    seconds: Math.round(buffer.duration * 10) / 10,
    loudest: buffer.getChannelData(0).reduce((loudest, sample) => Math.max(loudest, Math.abs(sample)), 0)
  })))
  return { canPlayType, isTypeSupported, decodingInfo, webCodecs, frame, audio }
})()`

const Frame = Schema.Union([
  Schema.String,
  Schema.Struct({
    width: Schema.Number,
    height: Schema.Number,
    shown: Schema.Boolean
  })
])

const Audio = Schema.Union([Schema.String, Schema.Struct({ seconds: Schema.Number, loudest: Schema.Number })])

const Reading = Schema.Struct({
  canPlayType: Schema.Record(Schema.String, Schema.String),
  isTypeSupported: Schema.Record(Schema.String, Schema.Boolean),
  decodingInfo: Schema.Record(Schema.String, Schema.Union([Schema.Boolean, Schema.String])),
  webCodecs: Schema.Record(Schema.String, Schema.Union([Schema.Boolean, Schema.String])),
  frame: Frame,
  audio: Audio
})

/** Serves an empty page and the clip on 127.0.0.1 until the scope closes. */
const serveClip = Effect.fn("Codecs.serveClip")(function*() {
  const bytes = yield* (yield* FileSystem.FileSystem).readFile(clip)
  const server = createServer((request, response) => {
    if (request.url === "/clip.mp4") {
      response.writeHead(200, { "content-type": "video/mp4", "content-length": bytes.byteLength }).end(bytes)
    } else {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end("<!doctype html><body>")
    }
  })
  return `http://127.0.0.1:${yield* listen(server)}/`
})

/**
 * What a page reads of H.264 and AAC (`readCodecs`) in a Session as the
 * Engine makes one where it presents the machine: by
 * `Xrio.createSessionContext`, with no Persona.
 */
const readInSession = Effect.fn("Codecs.readInSession")(function*() {
  const url = yield* serveClip()
  const browser = yield* launch([])
  const page = yield* openPageIn(yield* BrowserContext.make(browser, { session: {} }), url)
  const reading = yield* page.send(
    "Runtime.evaluate",
    { expression: readCodecs, awaitPromise: true, returnByValue: true },
    { timeout: Duration.toMillis(browserEventBound) }
  )
  yield* closeBrowser(browser)
  return yield* Schema.decodeUnknownEffect(Reading)(reading.result.value)
}, Effect.scoped)

layer(NodeServices.layer, { excludeTestServices: true, concurrent: concurrentTests })("Codecs", (it) => {
  // Where the Engine presents Personas, a Session answers for its codecs as
  // its Persona's system does, which tests/persona/Media.test.ts holds.
  skipAllUnless(
    !personasHere,
    "the Engine presents Personas here, and a Session's media answers are its Persona's, which the Persona tests hold"
  )

  it.effect(
    "a Session presenting the machine answers for H.264 and AAC as Google Chrome does, and plays both from the codec library",
    () =>
      Effect.gen(function*() {
        const reading = yield* readInSession()
        // Chrome's answers, read in Chrome for Testing of Xrio Browser's
        // Chromium version when they were read:
        // every type, and an ADTS stream, reported supported.
        assert.deepStrictEqual(reading.canPlayType, {
          ...Object.fromEntries(proprietaryTypes.map((type) => [type, "probably"])),
          "audio/aac": "probably"
        })
        assert.deepStrictEqual(reading.isTypeSupported, {
          ...Object.fromEntries(proprietaryTypes.map((type) => [type, true])),
          "audio/aac": true
        })
        assert.deepStrictEqual(reading.decodingInfo, { "avc1.42E01E": true, "mp4a.40.2": true })
        assert.deepStrictEqual(reading.webCodecs, { "avc1.42E01E": true, "mp4a.40.2": true })
        // The answers alone come from the build's settings. The clip's MP4 is
        // demuxed by FFmpeg (FFmpegDemuxer), and Web Audio decodes its AAC
        // with FFmpeg (media's AudioFileReader), so a frame shown and the
        // tone decoded show the library that holds the codecs is there and
        // used. Which decoder takes the H.264 frames is the system's choice:
        // on macOS, VideoToolbox.
        assert.typeOf(reading.frame, "object", `the video played: ${JSON.stringify(reading.frame)}`)
        if (typeof reading.frame !== "string") {
          assert.deepStrictEqual(reading.frame, { width: 64, height: 64, shown: true })
        }
        assert.typeOf(reading.audio, "object", `the audio decoded: ${JSON.stringify(reading.audio)}`)
        if (typeof reading.audio !== "string") {
          assert.strictEqual(reading.audio.seconds, 1)
          assert.isAbove(reading.audio.loudest, 0.1, "the tone, not silence")
        }
      })
  )
})
