// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The one rule for a verified download of what a release list names, a
 * build's archive or the location database: saved held to the length the
 * list gives, and used only once its length and SHA-256 are the list's.
 */
import { ReleaseList } from "@xrio-ai/engine/Settings"
import { Duration, Effect, FileSystem, Schema } from "effect"
import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import type { IncomingMessage } from "node:http"
import { pipeline } from "node:stream/promises"
import * as PathNaming from "./PathNaming.ts"

/** A download cannot be had, or is not what the list gives, and why. */
class DownloadProblem extends Schema.TaggedError<DownloadProblem>()("DownloadProblem", { message: Schema.String }) {}

const problem = (message: string) => new DownloadProblem({ message })

/** The SHA-256 of `bytes`, as the list writes one: 64 lowercase hexadecimal digits. */
export const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

/** How long a download may send nothing before it is given up, by default. */
const quietLimit = Duration.seconds(60)

/**
 * Writes `response`'s body to `file`, a new file only this user can read,
 * hashing it as it comes, and stops past `size` bytes, the length the list
 * gives, or once it has sent nothing for `quiet`: its length and its SHA-256.
 * A system's error is named as `naming` names it.
 */
const save = Effect.fn("VerifiedDownload.save")(function*(
  response: IncomingMessage,
  file: string,
  size: number,
  quiet: Duration.Duration,
  from: string,
  naming: PathNaming.PathNaming
) {
  let bytes = 0
  let tooLong = false
  let silent = false
  const hash = createHash("sha256")
  const saved = yield* Effect.tryPromise({
    try: async (signal) => {
      response.socket.setTimeout(Duration.toMillis(quiet), () => {
        silent = true
        response.destroy()
      })
      await pipeline(
        response,
        async function*(chunks: AsyncIterable<Buffer>) {
          for await (const chunk of chunks) {
            bytes += chunk.length
            if (bytes > size) {
              tooLong = true
              response.destroy()
              return
            }
            hash.update(chunk)
            yield chunk
          }
        },
        // Made already, by `download`, in a step a stop does not cut.
        createWriteStream(file, { flags: "r+" }),
        { signal }
      )
      return { bytes, sha256: hash.digest("hex") }
    },
    catch: (error) =>
      problem(
        tooLong
          ? `it is longer than the ${size} bytes ${from} gives`
          : silent
          ? `it sent nothing for ${Duration.format(quiet)}`
          : `it could not be saved: ${naming.error(error, PathNaming.nodeText(error))}`
      )
  })
  // A body cut short past its length can end as a whole pipeline does.
  if (tooLong) return yield* problem(`it is longer than the ${size} bytes ${from} gives`)
  return saved
})

/** What a download must be, as the list gives it: its length in bytes, and its SHA-256. */
export interface Expected {
  readonly size: number
  readonly sha256: string
  /** What gives them, as the failures name it: "the list" where not given. */
  readonly from?: string
}

/**
 * Downloads `url`, which the list at `listUrl` named, into `file`, which it
 * makes new and only this user's, and verifies it: the one rule for what a
 * verified download is, for a build's archive and the location database
 * alike. Only a folder no other account may write in keeps `file` as it was
 * verified, as its caller's is. The download is asked for as
 * `ReleaseList.openDownload` asks, saved held to the length `expected` gives
 * and given up once it has sent nothing for `quiet` (`save`), and then its
 * length and SHA-256 must be `expected`'s.
 * Only then does it succeed, `file` holding the bytes verified. Whatever
 * fails, or stops it once `file` is made, `file` is removed; a `file` there
 * already is refused, and left as it is. Its failure, given and recorded on
 * its spans, names `file`, and a system's error, as `options.naming` names
 * them, as written where not given.
 */
export const download = Effect.fn("VerifiedDownload.download")(function*(
  url: URL,
  listUrl: URL,
  file: string,
  expected: Expected,
  options: {
    /** How long it may send nothing before it is given up, `quietLimit` where not given. */
    readonly quiet?: Duration.Duration | undefined
    readonly naming?: PathNaming.PathNaming | undefined
  } = {}
) {
  const fileSystem = yield* FileSystem.FileSystem
  const { naming = PathNaming.asWritten, quiet = quietLimit } = options
  const from = expected.from ?? "the list"
  const fetched = Effect.gen(function*() {
    const saved = yield* Effect.scoped(
      Effect.flatMap(
        ReleaseList.openDownload(url, listUrl, ReleaseList.defaultMaxWait),
        (response) => save(response, file, expected.size, quiet, from, naming)
      )
    ).pipe(Effect.catchTag("ReleaseUnavailable", (error) => Effect.fail(problem(error.reason))))
    if (saved.bytes !== expected.size) {
      return yield* problem(`it is ${saved.bytes} bytes long, where ${from} gives ${expected.size}`)
    }
    return yield* saved.sha256 === expected.sha256
      ? Effect.void
      : Effect.fail(problem(`its SHA-256 is not the one ${from} gives`))
  })
  // The file made, and its removal on any failure set, as one step a stop does not cut, so that a stop leaves no
  // file of its own; the download itself can still be stopped.
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.andThen(
      fileSystem.writeFile(file, new Uint8Array(), { flag: "wx", mode: 0o600 }),
      restore(fetched).pipe(Effect.onError(() => Effect.ignore(fileSystem.remove(file, { force: true }))))
    )
  ).pipe(Effect.catchTag("PlatformError", (error) => Effect.fail(problem(naming.platformError(error, file).message))))
})

/**
 * The bytes of `file`, a download `download` verified, read whole once and
 * verified again, against `expected`'s length and SHA-256: so that the bytes
 * a caller then uses are the ones checked, whatever happened to the file
 * since, as a caller that reads it a second time needs. A failure to read
 * it names `file` as `naming` names it.
 */
export const readVerified = Effect.fn("VerifiedDownload.readVerified")(function*(
  file: string,
  expected: Expected,
  naming: PathNaming.PathNaming = PathNaming.asWritten
) {
  const fileSystem = yield* FileSystem.FileSystem
  const bytes = yield* fileSystem.readFile(file).pipe(
    Effect.mapError((error) => problem(`it could not be read again: ${naming.platformError(error, file).message}`))
  )
  if (bytes.length !== expected.size || sha256Of(bytes) !== expected.sha256) {
    return yield* problem("it is no longer the file verified")
  }
  return bytes
})
