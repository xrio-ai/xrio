// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a running Engine says of itself, as `GET /v1/engine` answers it to a
 * command of this machine that found it (`Finder.look`): its browser, what
 * its release check has found, and the settings it runs with.
 *
 * @module
 */
import { Duration, Effect, Option, Redacted, Schema } from "effect"
import { request } from "node:http"
import {
  BrowserCheck,
  EngineDescription,
  EngineDescriptionResponse,
  type EngineOutdated,
  ErrorBody,
  errorInfo,
  fromErrorBody,
  ReleaseCheckState
} from "xrio-contract"
import * as EngineRecord from "./EngineRecord.ts"
import type { FoundEngine } from "./Finder.ts"

/** How long the Engine may take to say what it is before a command goes on without it. */
export const describeTimeout = Duration.seconds(2)

/**
 * The most bytes of the answer read: more than one holds, its settings'
 * digests and its start warnings at the contract's bounds among them, so
 * that another server's page is not read whole.
 */
const maxDescriptionBytes = 65_536

/** The states this `xrio` knows, each the `state` of a member of the contract's `ReleaseCheckState`. */
const knownStates: ReadonlySet<string> = new Set(ReleaseCheckState.members.map((member) => member.fields.state.literal))

/**
 * A release check's state this `xrio` does not know, as a newer Engine may
 * give: read openly, its state as text and the warning it gives, if any, so
 * that `xrio status` still says it. A state this `xrio` knows is never read
 * so: one whose fields the contract refuses is no description.
 */
export const UnknownReleaseCheck = Schema.Struct({
  state: Schema.String.check(
    Schema.makeFilter((state) => !knownStates.has(state) || "Expected a state this xrio does not know")
  ),
  warning: Schema.optionalKey(Schema.String)
})
export type UnknownReleaseCheck = typeof UnknownReleaseCheck.Type

/**
 * The Engine's last browser check as this `xrio` reads it: its browser and
 * result as text, so that a value a newer Engine gives still reads, and
 * `xrio status` says it as it is.
 */
export const ReadBrowserCheck = Schema.Struct({
  ...BrowserCheck.fields,
  browser: Schema.String,
  result: Schema.String
})
export type ReadBrowserCheck = typeof ReadBrowserCheck.Type

/**
 * What the Engine says of itself as this `xrio` reads it: the contract's,
 * with its release check's state and its last browser check read openly.
 */
export const ReadDescription = Schema.Struct({
  ...EngineDescription.fields,
  releaseCheck: Schema.Union([ReleaseCheckState, UnknownReleaseCheck]),
  lastBrowserCheck: Schema.optionalKey(ReadBrowserCheck)
})
export type ReadDescription = typeof ReadDescription.Type

const decodeErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBody))

/** The answer `body` of a `503`, as `ask` reads it: `engine_outdated`, when it is that error, or else unreadable. */
const outdatedOf = (body: string): Effect.Effect<Asked> =>
  Option.match(decodeErrorBody(body), {
    onNone: () => Effect.succeed(unreadable),
    onSome: (answer) =>
      fromErrorBody(answer).pipe(
        Effect.map((error): Asked => error._tag === "EngineOutdated" ? { _tag: "Outdated", error } : unreadable),
        Effect.orElseSucceed(() => unreadable)
      )
  })

const decodeDescription = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ ...EngineDescriptionResponse.fields, data: ReadDescription }))
)

/**
 * What the Engine `engine` says of itself, asked with its key within
 * `describeTimeout`: the `data` of a `200` whose body the contract's
 * `EngineDescriptionResponse` decodes, its release check's state read
 * openly (`ReadDescription`), or none, for any other answer, none
 * in time, or one past `maxDescriptionBytes`. Sent as the look's requests
 * are (`Finder.ask`): only to a URL an Engine listens at
 * (`EngineRecord.isEngineUrl`), by `node:http` with an agent of its own, so
 * that no proxy the environment names carries it, with no redirect followed,
 * and with the key set on the request rather than among the options
 * `NODE_DEBUG=net` writes. One call takes the URL and the key from the
 * Engine the look found, after it proved it holds the key and is the record's
 * process (`Finder.look`): so it goes only to the URL of an Engine so proven.
 * A stated limit: this request carries the key on a new connection after the
 * proof, since the Engine serves one request a connection, so a process that
 * takes the Engine's port in that instant receives it and its key.
 */
export const describe = Effect.fn("EngineAsked.describe")(function*(engine: FoundEngine) {
  const asked = yield* ask(engine)
  return asked._tag === "Read" ? Option.some(asked.description) : Option.none<ReadDescription>()
})

/**
 * What came of asking the Engine what it is (`ask`): its description, read
 * as `describe` reads it; its `engine_outdated`, the answer of an Engine
 * older than its state directory's database to every request, which a
 * command ends with; an answer that gives none this `xrio` reads, a
 * status other than `200`, a body the contract's response does not decode,
 * or one past `maxDescriptionBytes`; or no answer, a connection refused or
 * ended before the answer did, or none within `describeTimeout`.
 */
export type Asked =
  | { readonly _tag: "Read"; readonly description: ReadDescription }
  | { readonly _tag: "Outdated"; readonly error: EngineOutdated }
  | { readonly _tag: "Unreadable" }
  | { readonly _tag: "NoAnswer" }

const unreadable: Asked = { _tag: "Unreadable" }
const noAnswer: Asked = { _tag: "NoAnswer" }

/**
 * What the Engine `engine` says of itself, asked with its key within
 * `describeTimeout`, with what came of it (`Asked`), so that a command can
 * tell an Engine that did not answer from one whose answer it cannot read,
 * and one older than its state directory's database from both. Sent as the
 * look's requests are (`Finder.ask`): only to a URL an Engine listens at
 * (`EngineRecord.isEngineUrl`), by `node:http` with an agent of its own, so
 * that no proxy the environment names carries it, with no redirect followed,
 * and with the key set on the request rather than among the options
 * `NODE_DEBUG=net` writes; a URL no Engine listens at is asked nothing, and
 * read as an answer this `xrio` cannot read. One call takes the URL and the
 * key from the Engine the look found, after it proved it holds the key and
 * is the record's process (`Finder.look`): so it goes only to the URL of an
 * Engine so proven. A stated limit: this request carries the key on a new
 * connection after the proof, since the Engine serves one request a
 * connection, so a process that takes the Engine's port in that instant
 * receives it and its key. `describe` gives its description alone.
 */
export const ask = Effect.fn("EngineAsked.ask")(function*(engine: FoundEngine) {
  if (!EngineRecord.isEngineUrl(engine.url)) return unreadable
  return yield* Effect.callback<Asked>((resume) => {
    const sent = request(new URL("/v1/engine", engine.url), { agent: false }, (response) => {
      const chunks: Array<Buffer> = []
      let size = 0
      response.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > maxDescriptionBytes) {
          sent.destroy()
          resume(Effect.succeed(unreadable))
        } else {
          chunks.push(chunk)
        }
      })
      response.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8")
        if (response.statusCode === errorInfo.EngineOutdated.status) return resume(outdatedOf(body))
        const answer = response.statusCode === 200 ? decodeDescription(body) : Option.none()
        resume(Effect.succeed(Option.match(answer, {
          onNone: () => unreadable,
          onSome: ({ data }): Asked => ({ _tag: "Read", description: data })
        })))
      })
      response.on("error", () => resume(Effect.succeed(noAnswer)))
    })
    sent.on("error", () => resume(Effect.succeed(noAnswer)))
    sent.setHeader("authorization", `Bearer ${Redacted.value(engine.key)}`)
    sent.end()
    return Effect.sync(() => sent.destroy())
  }).pipe(Effect.timeoutOrElse({ duration: describeTimeout, orElse: () => Effect.succeed(noAnswer) }))
})
