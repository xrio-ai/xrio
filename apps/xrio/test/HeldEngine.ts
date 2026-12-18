// SPDX-License-Identifier: AGPL-3.0-only
/**
 * A stand-in for an Engine on a state directory, for the commands that find
 * one and ask it to stop: `xrio status`, `xrio stop` and `xrio update`.
 */
import { assert } from "@effect/vitest"
import { listen } from "@xrio-ai/engine/test/Servers"
import { Effect, FileSystem, Redacted, Schema } from "effect"
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer, type IncomingMessage } from "node:http"
import type { Socket } from "node:net"
import { join } from "node:path"
import { EngineProofRequest, EngineStopRequest } from "xrio-contract"
import * as EngineProof from "../src/EngineProof.ts"
import * as EngineRecord from "../src/EngineRecord.ts"
import * as KeyFile from "../src/KeyFile.ts"
import { version } from "../src/Version.ts"
import * as EngineRecordProcess from "./EngineRecordProcess.ts"

/** A key as an Engine writes its key file: 32 random bytes, in base64url, and a line break. */
export const newKey = () => `${randomBytes(32).toString("base64url")}\n`

/** A request a stand-in received, as `standIn` gives it to its answer. */
export interface Asked {
  readonly method: string | undefined
  readonly url: string | undefined
  /** Whether it carried the key file's key. */
  readonly keyed: boolean
  readonly body: string
  /** The key file's key. */
  readonly key: Redacted.Redacted
  /** The process the record now names. */
  readonly recordPid: () => number
  /** The id of the Engine's instance the record now gives, the empty one for none, as a client reads it. */
  readonly recordInstance: () => string
  /** The challenges the stand-in gave for a stop and has not taken yet. */
  readonly challenges: Set<string>
  /** The holder: its process, and its end by SIGTERM, as an Engine asked to stop ends. */
  readonly holder: { readonly pid: number; readonly stop: () => void }
}

/** A stand-in's answer: a status and a body, with `close` to end the connection after it. */
export interface Answer {
  readonly status: number
  readonly body: string
  readonly close?: boolean
}

/** A stand-in's answer, or `drop` to end the connection without one. */
export type Answered = Answer | "drop"

/**
 * A stand-in for an Engine on `directory`: a process that holds it with a
 * record naming a listener of the test's own on `127.0.0.1`, which answers
 * every request as `answer` says, and the key file. Gives the holder and the
 * requests the listener received.
 */
export const standIn = (directory: string, answer: (asked: Asked) => Answered) =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const key = newKey()
    yield* fileSystem.writeFileString(join(directory, KeyFile.fileName), key, { mode: 0o600 })
    const recordFile = join(directory, EngineRecord.recordFileName)
    const record = () =>
      Schema.decodeUnknownSync(Schema.fromJsonString(EngineRecord.EngineRecord))(readFileSync(recordFile, "utf8"))
    const recordPid = () => record().pid
    const recordInstance = () => record().instance ?? ""
    const received: Array<IncomingMessage> = []
    const challenges = new Set<string>()
    // Filled in once the holder has started, which is after the listener.
    const holding = { pid: 0, stop: () => {} }
    const server = createServer((request, response) => {
      received.push(request)
      const chunks: Array<Buffer> = []
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => {
        const answered = answer({
          method: request.method,
          url: request.url,
          keyed: request.headers.authorization === `Bearer ${key.trim()}`,
          body: Buffer.concat(chunks).toString("utf8"),
          key: Redacted.make(key.trim()),
          recordPid,
          recordInstance,
          challenges,
          holder: holding
        })
        if (answered === "drop") {
          request.socket.destroy()
          return
        }
        response.writeHead(answered.status, {
          "content-type": "application/json",
          ...(answered.close === true ? { connection: "close" } : {})
        })
        response.end(answered.body)
      })
    })
    const port = yield* listen(server, new Set<Socket>())
    const holder = yield* EngineRecordProcess.start(directory, `http://127.0.0.1:${port}`)
    holding.pid = holder.child.pid ?? 0
    holding.stop = () => holder.child.kill("SIGTERM")
    assert.strictEqual(holder.line, "held")
    return { holder, received, server, port }
  })

/** Each request's method and path, as `standIn` received them. */
export const askedFor = (received: ReadonlyArray<IncomingMessage>) =>
  received.map((request) => `${request.method} ${request.url}`)

/**
 * The answer to a request for the proof in `asked`, made with `key` for the
 * process `pid` and the instance `instance`, by default the one the record
 * names, as the Engine that wrote it would.
 */
export const proofAnswer = (
  asked: Asked,
  key: Redacted.Redacted,
  pid: number,
  instance = asked.recordInstance()
): Answer => {
  const { challenge } = Schema.decodeUnknownSync(Schema.fromJsonString(EngineProofRequest))(asked.body)
  const digest = EngineProof.proofDigest(key, challenge, pid, instance)
  return { status: 200, body: JSON.stringify({ data: { digest }, meta: { requestId: "r0" } }) }
}

export const unauthorized = {
  status: 401,
  body: JSON.stringify({ error: { type: "unauthorized", message: "no key" } })
}

/**
 * What a stand-in Engine says of itself: this release of `xrio`, started by
 * `xrio serve`, Xrio Browser, and a newer build its release check warns of.
 */
export const description = {
  version,
  startedByClient: false,
  browser: { product: "HeadlessChrome/156.0.8078.80", version: "156.0.8078.80", xrioBrowser: true },
  releaseCheck: {
    state: "newer",
    version: "156.0.8078.95",
    warning: "A newer security build of Xrio Browser, 156.0.8078.95, is available: this Engine runs 156.0.8078.80"
  }
} as const

/**
 * The answers an Engine gives: its proof, without a key, of the challenge for
 * the process its record names; a challenge for a stop; its stop, which ends
 * the holder, for a request made with the key for that process and a
 * challenge it gave, once; with the key, its health and what it says of
 * itself (`description`) at `GET /v1/engine`; and the refusal it gives
 * otherwise.
 */
export const engineAnswer = (asked: Asked): Answered => {
  if (asked.method === "POST" && asked.url === "/v1/engine/proof") {
    return proofAnswer(asked, asked.key, asked.recordPid())
  }
  if (asked.method === "POST" && asked.url === "/v1/engine/challenge") {
    const challenge = EngineProof.newChallenge()
    asked.challenges.add(challenge)
    return { status: 200, body: JSON.stringify({ data: { challenge }, meta: { requestId: "r3" } }) }
  }
  if (asked.method === "POST" && asked.url === "/v1/engine/stop") {
    // Taken as the Engine takes it: made with the key for the process and the instance the record names, and then
    // with a challenge it gave, which it takes then alone.
    const { challenge, digest } = Schema.decodeUnknownSync(Schema.fromJsonString(EngineStopRequest))(asked.body)
    if (!EngineProof.asksStop(asked.key, challenge, asked.recordPid(), asked.recordInstance(), digest)) {
      return unauthorized
    }
    if (!asked.challenges.delete(challenge)) return unauthorized
    asked.holder.stop()
    return { status: 200, body: JSON.stringify({ data: { status: "stopping" }, meta: { requestId: "r2" } }) }
  }
  if (!asked.keyed) return unauthorized
  if (asked.url === "/v1/engine") {
    return { status: 200, body: JSON.stringify({ data: description, meta: { requestId: "r4" } }) }
  }
  return { status: 200, body: JSON.stringify({ data: { status: "ok" }, meta: { requestId: "r1" } }) }
}
