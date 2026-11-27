// SPDX-License-Identifier: AGPL-3.0-only
// @ts-check
// Runs the packed SDK as a program installs it, in the runtime that runs this
// file, against a stand-in of an Engine on 127.0.0.1: both clients, the
// Promise client and the Effect client, read the key from a key file, ask for
// the Engine's health, are refused with the contract's error, and follow a
// Batch's events to their end. So that a runtime the SDK names, Node at its
// floor among them, is shown to run what the SDK uses of it: its HTTP
// client, its streams of server-sent events, its file reads and its timers.
// Prints one line naming the runtime and exits 0, or throws.
//
// The stand-in's answers are the packed contract's own: each is read and
// written by the contract's schema of it, and each error made by
// `toErrorBody` at the status the contract's `errorInfo` gives it, so that a
// change of the contract's wire format fails this check rather than leave it
// answering in an old one. Only the event stream's framing, its `id:`,
// `event:` and `data:` lines, is written here. It is a stand-in, not `xrio serve`,
// as an Engine starts a browser as it starts, which the check's job has not.
//
// TypeScript checks this file in the program it runs in, against the packed
// files' own types (program.sh), so that an export whose types a program
// cannot use fails, as a TypeScript program would.
//
// usage: <runtime> runtime-check.mjs, from a folder where both packed files and Effect are installed
//
// It runs in a program of its own outside the workspace (check-runtimes.sh),
// so knip, which reads the workspace's dependencies, leaves it out.
import {
  BatchEventResponse,
  ErrorBody,
  errorInfo,
  ForbiddenTarget,
  HealthResponse,
  NotFound,
  toErrorBody,
  Unauthorized
} from "@xrio/contract"
import { createClient, XrioApiError } from "@xrio/sdk"
import { XrioClient } from "@xrio/sdk/effect"
import { Effect, Schema, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"

const key = "q7Vh0cX2mB9sLr4tYw1nE8aKp5zJ3uGdF6iOxCeT0Hb"

/**
 * `json` as the contract's `schema` reads it and writes it again: what an
 * Engine would answer with, or a failure of the check when the contract no
 * longer takes it.
 *
 * @template T, E
 * @param {Schema.Codec<T, E>} schema
 * @param {unknown} json
 * @returns {E}
 */
const wire = (schema, json) => Schema.encodeSync(schema)(Schema.decodeUnknownSync(schema)(json))

/**
 * @param {import("node:http").ServerResponse} response
 * @param {number} status
 * @param {unknown} body
 */
const answer = (response, status, body) => {
  response.writeHead(status, { "content-type": "application/json" })
  response.end(JSON.stringify(body))
}

const encodeErrorBody = Schema.encodeSync(ErrorBody)

/**
 * Answers with `error` as the Engine refuses with it: its body, as the
 * contract writes it (`toErrorBody`), at the status the contract gives it
 * (`errorInfo`), with the request's id `requestId`, if any.
 *
 * @param {import("node:http").ServerResponse} response
 * @param {import("@xrio/contract").XrioError} error
 * @param {string} [requestId]
 */
const refuse = (response, error, requestId) =>
  answer(response, errorInfo[error._tag].status, encodeErrorBody(toErrorBody(error, requestId)))

/** A Batch's events, each its kind, its sequence and the event as the stream carries it. */
const events = [
  {
    type: "pageEnded",
    sequence: 1,
    position: 0,
    page: { url: "https://example.com/", status: "failed", error: { type: "internal", message: "m", retryable: false } }
  },
  { type: "batchEnded", sequence: 2, status: "completed" }
].map((data) => ({ ...data, event: wire(BatchEventResponse, { data, meta: { requestId: "r3" } }) }))

const server = createServer((request, response) => {
  if (request.headers.authorization !== `Bearer ${key}`) {
    return refuse(response, new Unauthorized({ message: "No key" }))
  }
  if (request.url === "/v1/health") {
    return answer(response, 200, wire(HealthResponse, { data: { status: "ok" }, meta: { requestId: "r1" } }))
  }
  if (request.url === "/v1/fetch") {
    const error = new ForbiddenTarget({ message: "Refused", url: "http://10.0.0.1/" })
    return refuse(response, error, "r2")
  }
  if (request.url === "/v1/jobs/j1/events") {
    response.writeHead(200, { "content-type": "text/event-stream" })
    for (const { event, sequence, type } of events) {
      response.write(`id: ${sequence}\nevent: ${type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    return response.end()
  }
  return refuse(response, new NotFound({ message: "None" }))
})
await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)))
const address = server.address()
const url = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`
// A state directory in the program's own folder, the only one the check reads or writes.
const stateDirectory = join(process.cwd(), "state")

/**
 * @param {boolean} condition
 * @param {string} what
 */
const check = (condition, what) => {
  if (!condition) throw new Error(`Expected ${what}`)
}

try {
  mkdirSync(stateDirectory)
  writeFileSync(join(stateDirectory, "engine.key"), `${key}\n`, { mode: 0o600 })
  const promised = await createClient({ url, stateDirectory })
  check((await promised.health()).data.status === "ok", "the Promise client's health")
  const rejected = await promised.fetch({ url: "http://10.0.0.1/" }).then(() => undefined, (error) => error)
  check(
    rejected instanceof XrioApiError && rejected.status === 403 && rejected.type === "forbidden_target",
    "a refusal"
  )
  const followed = []
  for await (const event of promised.batch.events("j1")) followed.push(event.data.type)
  check(followed.join() === "pageEnded,batchEnded", "the Promise client's events")

  await Effect.runPromise(
    Effect.gen(function*() {
      const client = yield* XrioClient.make({ url, stateDirectory })
      check((yield* client.health).data.status === "ok", "the Effect client's health")
      const failure = yield* Effect.flip(client.fetch({ url: "http://10.0.0.1/" }))
      check(failure._tag === "ForbiddenTarget", "the contract's error")
      const read = yield* Stream.runCollect(client.batch.events("j1"))
      check(read.map((event) => event.data.type).join() === "pageEnded,batchEnded", "the Effect client's events")
    }).pipe(Effect.provide(FetchHttpClient.layer))
  )
} finally {
  server.close()
  rmSync(stateDirectory, { recursive: true, force: true })
}

// Bun and Deno each name their own version in `process.versions`, beside the Node version they stand in for.
const { versions } = process
const runtime = versions["deno"] !== undefined
  ? `Deno ${versions["deno"]}`
  : versions["bun"] !== undefined
  ? `Bun ${versions["bun"]}`
  : `Node ${process.version}`
process.stdout.write(`${runtime}: both clients ran\n`)
