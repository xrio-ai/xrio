// SPDX-License-Identifier: AGPL-3.0-only
import { Deferred, Effect, Schema } from "effect"
import { createServer } from "node:http"
import { listen } from "../parity/Server.ts"
import type { Versions } from "./ReferenceVersion.ts"
import { ReferenceSetupError } from "./Setup.ts"

/** Widevine's key system, as pages name it. */
export const widevine = "com.widevine.alpha"

const video = "video/mp4; codecs=\"avc1.42E01E\""
const audio = "audio/mp4; codecs=\"mp4a.40.2\""

/** Widevine's robustness levels, from software to hardware, besides the empty one. */
const robustnessLevels = [
  "SW_SECURE_CRYPTO",
  "SW_SECURE_DECODE",
  "HW_SECURE_CRYPTO",
  "HW_SECURE_DECODE",
  "HW_SECURE_ALL"
]

/** H.264 video and AAC audio, in a CENC stream, with no robustness asked for. */
const plain = {
  initDataTypes: ["cenc"],
  videoCapabilities: [{ contentType: video }],
  audioCapabilities: [{ contentType: audio }]
}

const withVideo = (capability: Readonly<Record<string, string>>) => ({
  ...plain,
  videoCapabilities: [{ contentType: video, ...capability }]
})

const withAudio = (capability: Readonly<Record<string, string>>) => ({
  ...plain,
  audioCapabilities: [{ contentType: audio, ...capability }]
})

/** The persistent license configuration, which the page also asks for `MediaKeys` and a session of its type. */
const persistentLicense = { ...plain, persistentState: "required", sessionTypes: ["persistent-license"] }

/**
 * The configurations a page asks Widevine for, by name: each robustness level
 * for H.264 video and for AAC audio, VP9, AV1 and Opus with none, each
 * encryption scheme and other init data types for H.264, and persistence.
 */
const configurations = {
  plain,
  ...Object.fromEntries(robustnessLevels.map((robustness) => [`video ${robustness}`, withVideo({ robustness })])),
  ...Object.fromEntries(robustnessLevels.map((robustness) => [`audio ${robustness}`, withAudio({ robustness })])),
  "video vp09": {
    ...plain,
    videoCapabilities: [{ contentType: "video/webm; codecs=\"vp09.00.10.08\"" }],
    audioCapabilities: []
  },
  "video av01": withVideo({ contentType: "video/mp4; codecs=\"av01.0.04M.08\"" }),
  "audio opus": {
    ...plain,
    videoCapabilities: [],
    audioCapabilities: [{ contentType: "audio/webm; codecs=\"opus\"" }]
  },
  ...Object.fromEntries(
    ["cenc", "cbcs", "cbcs-1-9"].map((
      encryptionScheme
    ) => [`scheme ${encryptionScheme}`, withVideo({ encryptionScheme })])
  ),
  "init data webm": { ...plain, initDataTypes: ["webm"] },
  "init data keyids": { ...plain, initDataTypes: ["keyids"] },
  "persistent state": { ...plain, persistentState: "required" },
  "distinctive identifier": { ...plain, distinctiveIdentifier: "required" },
  "persistent license": persistentLicense
}

/** The other key systems a page asks for the plain configuration: one Chrome grants elsewhere, and Clear Key. */
const otherKeySystems = ["com.widevine.alpha.experiment", "org.w3.clearkey"]

/** The robustness levels Media Capabilities is asked about, by name, the empty one as `plain`. */
const decodingRobustness = { plain: "", SW_SECURE_DECODE: "SW_SECURE_DECODE", HW_SECURE_ALL: "HW_SECURE_ALL" }

/**
 * What a page asks of Encrypted Media Extensions when it checks for
 * Widevine, each answered as one value: the key system and configuration a
 * query is granted, or the name of the error that refused it. Then, where
 * Widevine grants the plain configuration, `MediaKeys` of it, HDCP policies,
 * and a temporary session's request; a persistent-license session of
 * `MediaKeys` the persistent license configuration grants, where it does;
 * and Media Capabilities about decoding with Widevine, failing where the
 * access it gives is neither null nor a `MediaKeySystemAccess`, so that no
 * report holds an access the page could not read. A session's message is
 * kept by its type and whether it has bytes alone: its bytes are a license
 * request, made by the module, which no answer keeps. Each answer is read
 * one at a time, in this order, so that none waits on another.
 */
const queries = `async () => {
  const widevine = ${JSON.stringify(widevine)}
  const configurations = ${JSON.stringify(configurations)}
  const settled = async (promise) => {
    try {
      return await promise
    } catch (error) {
      return error.name
    }
  }
  const granted = (access) => typeof access === "string"
    ? access
    : "granted " + access.keySystem + " " + JSON.stringify(access.getConfiguration())
  const answers = { keySystems: {}, mediaKeys: {}, decodingInfo: {} }
  for (const [name, configuration] of Object.entries(configurations)) {
    answers.keySystems[name] = granted(await settled(navigator.requestMediaKeySystemAccess(widevine, [configuration])))
  }
  for (const keySystem of ${JSON.stringify(otherKeySystems)}) {
    answers.keySystems[keySystem] = granted(await settled(navigator.requestMediaKeySystemAccess(keySystem, [configurations.plain])))
  }
  const mediaKeysOf = async (configuration) => {
    const access = await settled(navigator.requestMediaKeySystemAccess(widevine, [configuration]))
    return typeof access === "string" ? access : await settled(access.createMediaKeys())
  }
  // A Widevine PSSH box for one key ID, as a page's cenc init data carries it.
  const keyId = Array.from({ length: 16 }, (_, index) => index + 1)
  const psshData = [0x12, 0x10, ...keyId]
  const pssh = new Uint8Array([0, 0, 0, 32 + psshData.length, 0x70, 0x73, 0x73, 0x68, 0, 0, 0, 0,
    0xed, 0xef, 0x8b, 0xa9, 0x79, 0xd6, 0x4a, 0xce, 0xa3, 0xc8, 0x27, 0xdc, 0xd5, 0x1d, 0x21, 0xed,
    0, 0, 0, psshData.length, ...psshData])
  const mediaKeys = await mediaKeysOf(configurations.plain)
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
  }
  const persistentKeys = await mediaKeysOf(configurations["persistent license"])
  if (typeof persistentKeys === "string") {
    answers.mediaKeys["persistent-license session"] = persistentKeys
  } else {
    try {
      persistentKeys.createSession("persistent-license")
      answers.mediaKeys["persistent-license session"] = "created"
    } catch (error) {
      answers.mediaKeys["persistent-license session"] = error.name
    }
  }
  for (const [name, robustness] of Object.entries(${JSON.stringify(decodingRobustness)})) {
    const info = await settled(navigator.mediaCapabilities.decodingInfo({
      type: "media-source",
      video: { contentType: configurations.plain.videoCapabilities[0].contentType, width: 1280, height: 720, bitrate: 2000000, framerate: 30 },
      keySystemConfiguration: { keySystem: widevine, video: { robustness } }
    }))
    // The access a page is given, read as a granted one is: its key system and configuration.
    const access = typeof info === "string" ? null : info.keySystemAccess
    if (access !== null && !(access instanceof MediaKeySystemAccess)) {
      throw new TypeError("Media Capabilities gave a keySystemAccess that is not a MediaKeySystemAccess: " + String(access))
    }
    answers.decodingInfo[name] = typeof info === "string"
      ? info
      : {
        supported: info.supported,
        smooth: info.smooth,
        powerEfficient: info.powerEfficient,
        keySystemAccess: access === null ? null : access.keySystem + " " + JSON.stringify(access.getConfiguration())
      }
  }
  return answers
}`

/**
 * What Media Capabilities answered about decoding with Widevine, with the key
 * system and configuration of the access it gave, or null where it gave none;
 * or the name of the error it gave.
 */
const DecodingInfo = Schema.Union([
  Schema.String,
  Schema.Struct({
    supported: Schema.Boolean,
    smooth: Schema.Boolean,
    powerEfficient: Schema.Boolean,
    keySystemAccess: Schema.NullOr(Schema.String)
  })
])

/** What a page was answered, by query, as `queries` reads it. */
const Answers = Schema.Struct({
  keySystems: Schema.Record(Schema.String, Schema.String),
  mediaKeys: Schema.Record(Schema.String, Schema.String),
  decodingInfo: Schema.Record(Schema.String, DecodingInfo)
})
export type Answers = typeof Answers.Type

/** The names `queries` answers in each part of `Answers`; `mediaKeys` holds all five only where `MediaKeys` were made. */
export const queryNames = {
  keySystems: [...Object.keys(configurations), ...otherKeySystems],
  mediaKeys: ["create", "policy 1.0", "policy 2.2", "temporary session", "persistent-license session"],
  decodingInfo: Object.keys(decodingRobustness)
}

/** The page's answers do not name each of its queries, so that a comparison of them could miss one. */
class KeySystemsError extends Schema.TaggedError<KeySystemsError>()("KeySystemsError", {
  message: Schema.String
}) {}

/** Fails unless `answers` names each query `queries` asks, and no other. */
const answeredEach = (answers: Answers) => {
  const made = answers.mediaKeys["create"] === "created"
  const expected = {
    ...queryNames,
    mediaKeys: made ? queryNames.mediaKeys : ["create", "persistent-license session"]
  }
  const wrong = (["keySystems", "mediaKeys", "decodingInfo"] as const).filter((part) =>
    Object.keys(answers[part]).join("\n") !== expected[part].join("\n")
  )
  return wrong.length === 0
    ? Effect.succeed(answers)
    : Effect.fail(
      new KeySystemsError({ message: `The page did not answer each of its queries in ${wrong.join(", ")}` })
    )
}

/**
 * The page's script, which runs `queries` and gives the JSON the page posts:
 * their answers, or the error that ended them, which no answers decode from.
 */
export const report = `(${queries})().then(
  (answers) => JSON.stringify(answers),
  (error) => JSON.stringify({ failed: String(error) })
)`

/** The page that runs `report` as it loads, and posts what it gives to `/answers`. */
const page = `<!doctype html><title>Key systems</title><script>
${report}.then((body) => fetch("/answers", { method: "POST", body }))
</script>`

/** Decodes the answers `report` gives, and fails unless they name each query. */
export const answersFrom = Effect.fn("KeySystems.answersFrom")(function*(body: string) {
  return yield* answeredEach(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Answers))(body))
})

/**
 * Fails unless each of Xrio Browser's launches, given by their versions, is
 * the version `versions` pins, and the reference's launch the reference's
 * version for it (`ReferenceVersion.ts`): answers of two versions compare
 * nothing.
 */
export const comparableVersions = Effect.fn("KeySystems.comparableVersions")(function*(
  xrio: ReadonlyArray<string>,
  reference: string,
  versions: Versions
) {
  const other = xrio.find((version) => version !== versions.xrio)
  if (other === undefined && reference === versions.reference) return versions
  return yield* new ReferenceSetupError({
    message: `Xrio Browser is version ${other ?? versions.xrio} and Chrome for Testing ${reference}: the case ` +
      `compares only Xrio Browser of ${versions.xrio}, the version browser/chromium_version.txt pins, with ` +
      `Chrome for Testing of ${versions.reference}, the reference's version for it`
  })
})

/**
 * Serves the page on loopback, a secure context as Encrypted Media
 * Extensions need, and gives its address and `answersOf`, which runs a load
 * of it and gives the answers that load posts, once they name each query.
 * Each load is served anew, never from a cache.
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
  const answersOf = Effect.fn("KeySystems.answersOf")(function*<E, R>(load: Effect.Effect<unknown, E, R>) {
    posted = Deferred.makeUnsafe<string>()
    const awaited = posted
    yield* load
    return yield* answersFrom(yield* Deferred.await(awaited))
  })
  return { url: `http://127.0.0.1:${port}/`, answersOf }
})
