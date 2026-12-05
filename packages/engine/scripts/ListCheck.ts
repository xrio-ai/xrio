// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What the checks of a release's list share, the draft's before a person
 * publishes it (`DraftListCheck`) and the published one's before the
 * `release-list` branch serves it (`PublishedListCheck`): how a served list
 * is read as an Engine reads it, the refusal each check gives, how each reads
 * its files and says what passed, and how each runs as a command.
 */
// Imported by path: the package index also loads its Redis module, which needs
// the `redis` client we leave out (see pnpm-workspace.yaml).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Console, Effect, FileSystem, Layer, Option, Result, Schema } from "effect"
import * as ReleaseKeys from "../src/ReleaseKeys.ts"
import * as ReleaseList from "../src/ReleaseList.ts"

/** A release's list is refused by one of the checks, and why. */
export class ListRefused extends Schema.TaggedError<ListRefused>()("ListRefused", {
  message: Schema.String
}) {}

/** The refusal that says `message`. */
export const refused = (message: string) => new ListRefused({ message })

const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))

/** `value` as an object's fields, or none where it is no object. */
export const fieldsOf = (value: unknown): Readonly<Record<string, unknown>> =>
  Option.getOrElse(decodeRecord(value), () => ({}))

/** The list a verified text holds, as JSON, with every field the Engine's decoder leaves out. */
export const rawOf = (text: string): Record<string, unknown> => JSON.parse(text)

/**
 * `served`, a list as it is served, as an Engine reads it, or why it is
 * refused: no longer than an Engine reads (`ReleaseList.maxListBytes`), and
 * opened by a key this release trusts (`ReleaseList.opened`).
 */
export const openedOf = (what: string, served: Uint8Array, keys: ReadonlyArray<ReleaseKeys.TrustedKey>) => {
  if (served.length > ReleaseList.maxListBytes) {
    return Result.fail(
      `${what} is ${served.length} bytes long, past the ${ReleaseList.maxListBytes} an Engine reads`
    )
  }
  return Result.mapError(
    ReleaseList.opened(served, keys),
    (problem) => `${what} is refused, as an Engine refuses it: ${problem}`
  )
}

/** The bytes of the file at `path`, or a refusal that names it. */
export const readFile = Effect.fn("ListCheck.readFile")(function*(path: string) {
  const fileSystem = yield* FileSystem.FileSystem
  return yield* fileSystem.readFile(path).pipe(
    Effect.mapError((error) => refused(`${path} cannot be read: ${error.message}`))
  )
})

/** The line that says the list at `path` passed: the keys that signed it and when it was issued. */
export const passedLine = (path: string, { list, signedBy }: ReleaseList.Verified) =>
  `${path} passed: signed by ${signedBy.join(", ")}, issued ${new Date(list.issuedAt).toISOString()}`

/**
 * Runs `command`, the check `name` as the process's arguments give it,
 * trusting this release's keys, or `keys` where a test of the scripts that
 * run it gives its own; a refusal is printed after the check's name, and the
 * process exits 1.
 */
export const runCheck = <E>(
  name: string,
  command: Effect.Effect<void, E | ListRefused, Layer.Success<typeof NodeServices.layer>>,
  keys: ReadonlyArray<ReleaseKeys.TrustedKey> | undefined
) =>
  command.pipe(
    Effect.catchIf(
      (error): error is ListRefused => error instanceof ListRefused,
      (error) =>
        Effect.andThen(
          Console.error(`${name}: ${error.message}`),
          Effect.sync(() => {
            process.exitCode = 1
          })
        )
    ),
    (effect) => keys === undefined ? effect : Effect.provideService(effect, ReleaseKeys.Trusted, keys),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain
  )
