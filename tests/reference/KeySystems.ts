// SPDX-License-Identifier: AGPL-3.0-only
import { Deferred, Effect, Schema } from "effect"
import { createServer } from "node:http"
import { listen } from "../parity/Server.ts"

/** Widevine's key system, as pages name it. */
export const widevine = "com.widevine.alpha"

/**
 * What a page asks of Encrypted Media Extensions when it checks for
 * Widevine, each answered as one value: the configuration a query is granted,
 * or the name of the error that refused it. A page that plays protected video
 * asks for the robustness levels it needs, for its codecs and encryption
 * schemes, and for persistence, then creates `MediaKeys` and a session, and
 * asks Media Capabilities about decoding with a key system. A session's
 * message is kept by its type and whether it has bytes alone: its bytes are a
 * license request, made by the module, which no answer keeps. Each answer is
 * read one at a time, in this order, so that none waits on another.
 */
const queries = `async () => {
  const widevine = ${JSON.stringify(widevine)}
  const video = 'video/mp4; codecs="avc1.42E01E"'
  const audio = 'audio/mp4; codecs="mp4a.40.2"'
  const plain = { initDataTypes: ["cenc"], videoCapabilities: [{ contentType: video }], audioCapabilities: [{ contentType: audio }] }
  const withVideo = (capability) => ({ ...plain, videoCapabilities: [{ contentType: video, ...capability }] })
  const withAudio = (capability) => ({ ...plain, audioCapabilities: [{ contentType: audio, ...capability }] })
  const configurations = {
    plain,
    ...Object.fromEntries(["SW_SECURE_CRYPTO", "SW_SECURE_DECODE", "HW_SECURE_CRYPTO", "HW_SECURE_DECODE", "HW_SECURE_ALL"]
      .map((robustness) => ["video " + robustness, withVideo({ robustness })])),
    ...Object.fromEntries(["SW_SECURE_CRYPTO", "HW_SECURE_CRYPTO"]
      .map((robustness) => ["audio " + robustness, withAudio({ robustness })])),
    "video vp09": { ...plain, videoCapabilities: [{ contentType: 'video/webm; codecs="vp09.00.10.08"' }], audioCapabilities: [] },
    "video av01": withVideo({ contentType: 'video/mp4; codecs="av01.0.04M.08"' }),
    "audio opus": { ...plain, videoCapabilities: [], audioCapabilities: [{ contentType: 'audio/webm; codecs="opus"' }] },
    ...Object.fromEntries(["cenc", "cbcs", "cbcs-1-9"]
      .map((encryptionScheme) => ["scheme " + encryptionScheme, withVideo({ encryptionScheme })])),
    "init data webm": { ...plain, initDataTypes: ["webm"] },
    "init data keyids": { ...plain, initDataTypes: ["keyids"] },
    "persistent state": { ...plain, persistentState: "required" },
    "distinctive identifier": { ...plain, distinctiveIdentifier: "required" },
    "persistent license": { ...plain, persistentState: "required", sessionTypes: ["persistent-license"] }
  }
  const settled = async (promise) => {
    try {
      return await promise
    } catch (error) {
      return error.name
    }
  }
  const granted = (access) => typeof access === "string" ? access : "granted " + JSON.stringify(access.getConfiguration())
  const answers = { keySystems: {}, mediaKeys: {}, decodingInfo: {} }
  for (const [name, configuration] of Object.entries(configurations)) {
    answers.keySystems[name] = granted(await settled(navigator.requestMediaKeySystemAccess(widevine, [configuration])))
  }
  for (const keySystem of ["com.widevine.alpha.experiment", "org.w3.clearkey"]) {
    answers.keySystems[keySystem] = granted(await settled(navigator.requestMediaKeySystemAccess(keySystem, [plain])))
  }
  // A Widevine PSSH box for one key ID, as a page's cenc init data carries it.
  const keyId = Array.from({ length: 16 }, (_, index) => index + 1)
  const psshData = [0x12, 0x10, ...keyId]
  const pssh = new Uint8Array([0, 0, 0, 32 + psshData.length, 0x70, 0x73, 0x73, 0x68, 0, 0, 0, 0,
    0xed, 0xef, 0x8b, 0xa9, 0x79, 0xd6, 0x4a, 0xce, 0xa3, 0xc8, 0x27, 0xdc, 0xd5, 0x1d, 0x21, 0xed,
    0, 0, 0, psshData.length, ...psshData])
  const access = await settled(navigator.requestMediaKeySystemAccess(widevine, [plain]))
  const mediaKeys = typeof access === "string" ? access : await settled(access.createMediaKeys())
  answers.mediaKeys.create = typeof mediaKeys === "string" ? mediaKeys : "created"
  if (typeof mediaKeys !== "string") {
    for (const minHdcpVersion of ["1.0", "2.2"]) {
      answers.mediaKeys["policy " + minHdcpVersion] = await settled(mediaKeys.getStatusForPolicy({ minHdcpVersion }))
    }
    const session = mediaKeys.createSession("temporary")
    const message = new Promise((resolve) => {
      session.addEventListener("message", (event) => resolve(event.messageType + (event.message.byteLength > 0 ? " with bytes" : " empty")), { once: true })
      setTimeout(() => resolve("no message in ten seconds"), 10000)
    })
    const request = await settled(session.generateRequest("cenc", pssh))
    answers.mediaKeys["temporary session"] = typeof request === "string" ? request : await message
    await settled(session.close())
    try {
      mediaKeys.createSession("persistent-license")
      answers.mediaKeys["persistent-license session"] = "created"
    } catch (error) {
      answers.mediaKeys["persistent-license session"] = error.name
    }
  }
  for (const robustness of ["", "SW_SECURE_DECODE", "HW_SECURE_ALL"]) {
    const info = await settled(navigator.mediaCapabilities.decodingInfo({
      type: "media-source",
      video: { contentType: video, width: 1280, height: 720, bitrate: 2000000, framerate: 30 },
      keySystemConfiguration: { keySystem: widevine, video: { robustness } }
    }))
    answers.decodingInfo[robustness || "plain"] = typeof info === "string"
      ? info
      : { supported: info.supported, smooth: info.smooth, powerEfficient: info.powerEfficient, keySystemAccess: info.keySystemAccess !== null }
  }
  return answers
}`

/** What a page was answered, by query, as `queries` reads it. */
export const Answers = Schema.Struct({
  keySystems: Schema.Record(Schema.String, Schema.String),
  mediaKeys: Schema.Record(Schema.String, Schema.String),
  decodingInfo: Schema.Record(Schema.String, Schema.Unknown)
})
export type Answers = typeof Answers.Type

/** The page that runs `queries` as it loads, and posts their answers to `/answers`. */
const page = `<!doctype html><title>Key systems</title><script>
(${queries})().then(
  (answers) => fetch("/answers", { method: "POST", body: JSON.stringify(answers) }),
  (error) => fetch("/answers", { method: "POST", body: JSON.stringify({ failed: String(error) }) })
)
</script>`

/**
 * Serves the page on loopback, a secure context as Encrypted Media
 * Extensions need, and gives its address and `answersOf`, which runs a load
 * of it and gives the answers that load posts. Each load is served anew,
 * never from a cache.
 */
export const serve = Effect.fn("KeySystems.serve")(function*() {
  let posted = Deferred.makeUnsafe<string>()
  const server = createServer((request, response) => {
    if (request.method === "POST" && request.url === "/answers") {
      const chunks: Array<Buffer> = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        Deferred.doneUnsafe(posted, Effect.succeed(Buffer.concat(chunks).toString("utf8")))
        response.writeHead(204).end()
      })
    } else {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(page)
    }
  })
  const port = yield* listen(server)
  const answersOf = <E, R>(load: Effect.Effect<unknown, E, R>) =>
    Effect.gen(function*() {
      posted = Deferred.makeUnsafe<string>()
      const awaited = posted
      yield* load
      return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Answers))(yield* Deferred.await(awaited))
    })
  return { url: `http://127.0.0.1:${port}/`, answersOf }
})
