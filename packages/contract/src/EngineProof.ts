// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { requestMetaAlone } from "./Common.ts"
import { requestDecoder } from "./Decoding.ts"
import { described } from "./Field.ts"

/** The label the Engine's proof is made under, ahead of the challenge, its process id and instance (`EngineProof`). */
export const engineProofLabel = "xrio-engine-proof-1"

/**
 * The label a client's request to stop is made under, ahead of the challenge,
 * the process and the instance (`EngineStopRequest`).
 */
export const engineStopLabel = "xrio-engine-stop-1"

/**
 * Text of 32 bytes in base64url with no padding, as a challenge and a digest
 * are written: 43 characters, the last of which carries the 32nd byte's last
 * four bits and two bits that are always 0, so that it is one of the 16 whose
 * value is a multiple of 4. Text another way, which would decode to the same
 * bytes as another, is refused.
 */
const thirtyTwoBytes = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u))

/**
 * A client's challenge to the Engine, `POST /v1/engine/proof`'s body: 32
 * random bytes the client made for this request alone, in base64url with no
 * padding, 43 characters.
 */
export const EngineProofRequest = Schema.Struct({
  challenge: described(
    thirtyTwoBytes,
    "32 random bytes made for this request alone, in base64url with no padding"
  )
})
export type EngineProofRequest = typeof EngineProofRequest.Type

/** Decodes a proof's request strictly, a field it does not take refused with `InvalidRequest` (`requestDecoder`). */
export const decodeEngineProofRequest = requestDecoder(EngineProofRequest)

/**
 * The Engine's proof that it holds the key file's key: an HMAC-SHA-256, keyed
 * with the UTF-8 of the key file's key, of the UTF-8 of `engineProofLabel`, a
 * 0 byte, the challenge as the request gave it, a 0 byte, the Engine's
 * process id in decimal digits, a 0 byte, and the id of this instance of the
 * Engine its record gives (`EngineRecord.instance`), in base64url with no
 * padding. A client that holds the key makes the same digest over the process
 * id and the instance its record of the Engine names, and compares the two in
 * constant time: so that the Engine shows it holds the key, and is the
 * process and the instance the record names, without the key being sent, and
 * the digest is of no use for another challenge, process or instance.
 */
export const EngineProof = Schema.Struct({
  digest: described(
    thirtyTwoBytes,
    `An HMAC-SHA-256 keyed with the UTF-8 of the key file's key, of the UTF-8 of ${engineProofLabel}, a 0 byte, the `
      + "challenge as the request gave it, a 0 byte, the Engine's process id in decimal digits, a 0 byte and the id "
      + "of its instance its record gives, in base64url with no padding"
  )
})
export type EngineProof = typeof EngineProof.Type

/**
 * The answer to `POST /v1/engine/proof`: the proof in `data`, and in `meta`
 * the request's id alone. Answered without a key, on a loopback connection
 * alone, as a challenge for a stop and the stop are (`keylessPathList`), and
 * it gives nothing but the digest.
 */
export const EngineProofResponse = Schema.Struct({
  data: described(EngineProof, "The Engine's proof that it holds the key file's key"),
  meta: requestMetaAlone
})
export type EngineProofResponse = typeof EngineProofResponse.Type

/** How long a challenge the Engine gave for its stop is taken for, in milliseconds (`EngineChallenge`). */
export const engineChallengeMs = 30_000

/**
 * The most bytes the Engine reads of the body of a request it serves without
 * a key, its proof's or its stop's: far more than a challenge and a digest
 * take, as any process of the machine may send one.
 */
export const maxEngineRequestBytes = 1_024

/**
 * A challenge the Engine gives for a request to stop it,
 * `POST /v1/engine/challenge`'s answer: 32 bytes, in base64url with no
 * padding, that say when they were given, with random bytes and a MAC only
 * that instance of the Engine can make, so that it keeps none of them. A
 * request to stop within `engineChallengeMs` of its being given takes it, and
 * only one whose digest holds: a request whose digest does not hold leaves it
 * to be taken, and once taken it is refused.
 */
export const EngineChallenge = Schema.Struct({
  challenge: described(
    thirtyTwoBytes,
    `32 bytes the Engine made, which say when they were given, taken by one request to stop it within ${
      engineChallengeMs / 1_000
    } seconds, in base64url with no padding`
  )
})
export type EngineChallenge = typeof EngineChallenge.Type

/** The answer to `POST /v1/engine/challenge`: the challenge in `data`, and in `meta` the request's id alone. */
export const EngineChallengeResponse = Schema.Struct({
  data: described(EngineChallenge, "A challenge for one request to stop the Engine"),
  meta: requestMetaAlone
})
export type EngineChallengeResponse = typeof EngineChallengeResponse.Type

/**
 * A client's request that the Engine stop, `POST /v1/engine/stop`'s body,
 * which shows the client holds the key file's key without sending it: a
 * challenge the Engine gave (`EngineChallenge`), and an HMAC-SHA-256 keyed
 * with the UTF-8 of the key file's key, of the UTF-8 of `engineStopLabel`, a
 * 0 byte, the challenge, a 0 byte, the process id of the Engine to stop in
 * decimal digits, a 0 byte, and the id of the Engine's instance its record
 * gives (`EngineRecord.instance`), in base64url with no padding. The Engine
 * makes the same digest over its own process id and instance, compares the
 * two in constant time, and only when they are equal takes the challenge, if
 * it gave it within `engineChallengeMs` and has not taken it, and stops: so
 * that the request stops the one instance it was made for, once, another
 * that took its port and process id since among those it does not, and
 * whatever it reaches learns nothing of the key.
 */
export const EngineStopRequest = Schema.Struct({
  challenge: described(thirtyTwoBytes, "A challenge the Engine gave, in base64url with no padding"),
  digest: described(
    thirtyTwoBytes,
    `An HMAC-SHA-256 keyed with the UTF-8 of the key file's key, of the UTF-8 of ${engineStopLabel}, a 0 byte, the `
      + "challenge, a 0 byte, the process id of the Engine to stop in decimal digits, a 0 byte and the id of its "
      + "instance its record gives, in base64url with no padding"
  )
})
export type EngineStopRequest = typeof EngineStopRequest.Type

/** Decodes a stop's request strictly, a field it does not take refused with `InvalidRequest` (`requestDecoder`). */
export const decodeEngineStopRequest = requestDecoder(EngineStopRequest)

/** That the Engine was asked to stop and is stopping, `POST /v1/engine/stop`'s answer. */
export const EngineStop = Schema.Struct({
  status: described(
    Schema.Literal("stopping"),
    "stopping: the Engine takes no new request, and exits once its work is ended or handed back and its browsers closed"
  )
})
export type EngineStop = typeof EngineStop.Type

/** The answer to `POST /v1/engine/stop`: that the Engine is stopping in `data`, and in `meta` the request's id alone. */
export const EngineStopResponse = Schema.Struct({
  data: described(EngineStop, "That the Engine is stopping"),
  meta: requestMetaAlone
})
export type EngineStopResponse = typeof EngineStopResponse.Type
