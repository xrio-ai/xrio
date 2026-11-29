// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What a running Engine says of itself, as `GET /v1/engine` answers it to a
 * command of this machine that found it (`Finder.look`): its browser, what
 * its release check has found, and the settings it runs with.
 *
 * @module
 */
import { EngineDescription, EngineDescriptionResponse, ReleaseCheckState } from "@xrio/contract"
import { Duration, Effect, Option, Redacted, Schema } from "effect"
import { request } from "node:http"
import * as EngineRecord from "./EngineRecord.ts"
import type { FoundEngine } from "./Finder.ts"

/** How long the Engine may take to say what it is before a command goes on without it. */
const describeTimeout = Duration.seconds(2)

/**
 * The most bytes of the answer read: more than one holds, its settings'
 * digests among them, so that another server's page is not read whole.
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

/** What the Engine says of itself as this `xrio` reads it: the contract's, with its release check's state read openly. */
export const ReadDescription = Schema.Struct({
  ...EngineDescription.fields,
  releaseCheck: Schema.Union([ReleaseCheckState, UnknownReleaseCheck])
})
export type ReadDescription = typeof ReadDescription.Type

const decodeDescription = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ ...EngineDescriptionResponse.fields, data: ReadDescription }))
)

/**
 * What the Engine `engine` says of itself, asked with its key within
 * `describeTimeout`: the `data` of a `200` whose body the contract's
 * `EngineDescriptionResponse` decodes, its release check's state read
 * openly (`ReadDescription`), or none, for any other answer, none
 * in time, or one past `maxDescriptionBytes`. Sent as the health request
 * is (`Finder.look`): only to a URL an Engine listens at
 * (`EngineRecord.isEngineUrl`), by `node:http` with an agent of its own, so
 * that no proxy the environment names carries it, with no redirect followed,
 * and with the key set on the request rather than among the options
 * `NODE_DEBUG=net` writes. One call takes the URL and the key from the
 * Engine the look found, after it answered its health request: so it goes
 * only where the health request went, with the key that went with it. That
 * answer does not prove that what listens holds the key, nor that it is the
 * Engine whose process the look read from the record. A stated limit: this
 * request goes on a new connection, so a process that takes the Engine's
 * port in the instant after the health answer receives it and its key, and
 * answers it, as one could take it before the health request
 * (`Finder.answers`). A proof that the Engine holds the key, sent before
 * this request, would not close that instant, since this request still
 * carries the key after it.
 */
export const describe = Effect.fn("EngineAsked.describe")(function*(engine: FoundEngine) {
  if (!EngineRecord.isEngineUrl(engine.url)) return Option.none<ReadDescription>()
  return yield* Effect.callback<Option.Option<ReadDescription>>((resume) => {
    const sent = request(new URL("/v1/engine", engine.url), { agent: false }, (response) => {
      const chunks: Array<Buffer> = []
      let size = 0
      response.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > maxDescriptionBytes) {
          sent.destroy()
          resume(Effect.succeed(Option.none()))
        } else {
          chunks.push(chunk)
        }
      })
      response.on("end", () => {
        const answer = response.statusCode === 200
          ? decodeDescription(Buffer.concat(chunks).toString("utf8"))
          : Option.none()
        resume(Effect.succeed(Option.map(answer, ({ data }) => data)))
      })
      response.on("error", () => resume(Effect.succeed(Option.none())))
    })
    sent.on("error", () => resume(Effect.succeed(Option.none())))
    sent.setHeader("authorization", `Bearer ${Redacted.value(engine.key)}`)
    sent.end()
    return Effect.sync(() => sent.destroy())
  }).pipe(Effect.timeoutOrElse({ duration: describeTimeout, orElse: () => Effect.succeed(Option.none()) }))
})
