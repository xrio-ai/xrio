// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { runInNewContext } from "node:vm"
import { answersFrom, comparableVersions, report, widevine } from "./KeySystems.ts"
import { versionsFor } from "./ReferenceVersion.ts"
import { ReferenceSetupError } from "./Setup.ts"

/** A key system configuration, as a page asks for one and an access gives it. */
type Configuration = Readonly<Record<string, unknown>>

/** What a stand-in browser grants: the access of each query, and what Media Capabilities gives. */
interface Grants {
  /** The key system an access for `keySystem` names. */
  readonly keySystemOf: (keySystem: string) => string
  /** The configuration an access for `configuration` gives. */
  readonly configurationOf: (configuration: Configuration) => Configuration
  /** The `keySystemAccess` Media Capabilities gives for decoding at `robustness`. */
  readonly decodingAccess: (robustness: string) => unknown
}

/** A stand-in for the browser's `MediaKeySystemAccess`, of the key system and configuration it was made with. */
class MediaKeySystemAccess {
  readonly keySystem: string
  readonly #configuration: Configuration
  constructor(keySystem: string, configuration: Configuration) {
    this.keySystem = keySystem
    this.#configuration = configuration
  }
  getConfiguration() {
    return this.#configuration
  }
  createMediaKeys() {
    return Promise.resolve(new MediaKeys())
  }
}

/** A stand-in for the browser's `MediaKeys`, whose sessions make a license request. */
class MediaKeys {
  getStatusForPolicy() {
    return Promise.resolve("usable")
  }
  createSession() {
    const listeners: Array<(event: unknown) => void> = []
    return {
      addEventListener: (_type: string, listener: (event: unknown) => void) => listeners.push(listener),
      generateRequest: () => {
        for (const listener of listeners) listener({ messageType: "license-request", message: { byteLength: 1 } })
        return Promise.resolve()
      },
      close: () => Promise.resolve()
    }
  }
}

/** A browser that grants every query as asked. */
const asAsked: Grants = {
  keySystemOf: (keySystem) => keySystem,
  configurationOf: (configuration) => configuration,
  decodingAccess: (robustness) =>
    new MediaKeySystemAccess(widevine, { videoCapabilities: [{ contentType: "video/mp4", robustness }] })
}

/** The JSON the page's script gives in a browser that grants as `grants` says. */
const reportIn = (grants: Grants) =>
  Effect.promise((): Promise<unknown> =>
    runInNewContext(report, {
      MediaKeySystemAccess,
      // Every session makes its request at once, so the page's ten-second wait never ends one.
      setTimeout: () => 0,
      navigator: {
        requestMediaKeySystemAccess: (keySystem: string, [configuration]: ReadonlyArray<Configuration>) =>
          Promise.resolve(
            new MediaKeySystemAccess(grants.keySystemOf(keySystem), grants.configurationOf(configuration ?? {}))
          ),
        mediaCapabilities: {
          decodingInfo: (
            { keySystemConfiguration }: { keySystemConfiguration: { video: { robustness: string } } }
          ) =>
            Promise.resolve({
              supported: true,
              smooth: true,
              powerEfficient: false,
              keySystemAccess: grants.decodingAccess(keySystemConfiguration.video.robustness)
            })
        }
      }
    })
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.String)))

/** The answers the page's script gives in a browser that grants as `grants` says. */
const answersIn = (grants: Grants) => reportIn(grants).pipe(Effect.flatMap(answersFrom))

describe("KeySystems", () => {
  it.effect("answers each query in a browser that grants them, naming the key system each access is of", () =>
    Effect.gen(function*() {
      const answers = yield* answersIn(asAsked)
      assert.match(answers.keySystems["plain"] ?? "", /^granted com\.widevine\.alpha \{/)
      assert.match(answers.keySystems["org.w3.clearkey"] ?? "", /^granted org\.w3\.clearkey \{/)
      assert.strictEqual(answers.mediaKeys["temporary session"], "license-request with bytes")
    }))

  it.effect("tells apart an access of another key system with the configuration asked for", () =>
    Effect.gen(function*() {
      const other = yield* answersIn({ ...asAsked, keySystemOf: (keySystem) => `${keySystem}.other` })
      assert.notDeepEqual((yield* answersIn(asAsked)).keySystems, other.keySystems)
    }))

  it.effect("tells apart a Media Capabilities access granting another robustness", () =>
    Effect.gen(function*() {
      const other = yield* answersIn({
        ...asAsked,
        decodingAccess: () =>
          new MediaKeySystemAccess(widevine, {
            videoCapabilities: [{ contentType: "video/mp4", robustness: "HW_SECURE_ALL" }]
          })
      })
      assert.notDeepEqual((yield* answersIn(asAsked)).decodingInfo, other.decodingInfo)
    }))

  it.effect("fails where Media Capabilities gives an access that is neither null nor a MediaKeySystemAccess", () =>
    Effect.gen(function*() {
      const malformed = [["none", undefined], ["a plain object", {}], ["a string", "granted"]] as const
      for (const [name, access] of malformed) {
        const body = yield* reportIn({ ...asAsked, decodingAccess: () => access })
        assert.match(body, /not a MediaKeySystemAccess/)
        assert.instanceOf(yield* Effect.flip(answersFrom(body)), Schema.SchemaError, name)
      }
      const none = yield* answersIn({ ...asAsked, decodingAccess: () => null })
      assert.deepStrictEqual(none.decodingInfo["plain"], {
        supported: true,
        smooth: true,
        powerEfficient: false,
        keySystemAccess: null
      })
    }))

  it.effect("passes launches all of the reference's version, and fails a Windows Persona launch at another", () =>
    Effect.gen(function*() {
      const pinned = versionsFor(new Map(), "156.0.8078.80")
      yield* comparableVersions(["156.0.8078.80", "156.0.8078.80"], "156.0.8078.80", pinned)
      const error = yield* Effect.flip(comparableVersions(["156.0.8078.80", "155.0.7999.1"], "156.0.8078.80", pinned))
      assert.instanceOf(error, ReferenceSetupError)
      assert.include(error.message, "155.0.7999.1")
    }))

  it.effect("passes a reference of the version the record gives for the pinned one, and no other", () =>
    Effect.gen(function*() {
      yield* comparableVersions(
        ["1.2.3.5", "1.2.3.5"],
        "1.2.3.4",
        versionsFor(new Map([["1.2.3.5", "1.2.3.4"]]), "1.2.3.5")
      )
      for (const known of [new Map(), new Map([["1.2.3.6", "1.2.3.4"]]), new Map([["1.2.3.5", "1.2.3.3"]])]) {
        const error = yield* Effect.flip(
          comparableVersions(["1.2.3.5", "1.2.3.5"], "1.2.3.4", versionsFor(known, "1.2.3.5"))
        )
        assert.include(error.message, "Chrome for Testing 1.2.3.4")
      }
      // A launch of Xrio Browser at the reference's version is a build left from it, not one of the pinned.
      const error = yield* Effect.flip(
        comparableVersions(["1.2.3.5", "1.2.3.4"], "1.2.3.4", versionsFor(new Map([["1.2.3.5", "1.2.3.4"]]), "1.2.3.5"))
      )
      assert.include(error.message, "Xrio Browser is version 1.2.3.4")
    }))
})
