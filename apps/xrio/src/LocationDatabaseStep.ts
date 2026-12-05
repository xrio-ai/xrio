// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The location database's step, which `xrio browser install` and `update`
 * take once the browser's step has ended, and which an Engine's automatic
 * update can take after it installs a build: where no setting names the
 * database, it fetches the one the release list gives the build this release
 * runs by default, unless the one in the setting's default place is as new
 * (`LocationDatabaseFetch`). It says nothing itself: it gives what it did
 * (`Step`), which each caller puts into its own words and exit code.
 */
import { ReleaseList } from "@xrio-dev/engine"
import { Effect, Option, Result, Schema } from "effect"
import { realpath } from "node:fs/promises"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import * as LocationDatabaseFetch from "./LocationDatabaseFetch.ts"
import * as PinnedBuild from "./PinnedBuild.ts"
import type { Reads } from "./Settings.ts"

/**
 * The release list the step fetches from could not be read, and why, in the
 * caller's words: none is named, it cannot be read or verified, or the
 * lists read before cannot be read or kept.
 */
export class ReleaseListNotRead extends Schema.TaggedError<ReleaseListNotRead>()("ReleaseListNotRead", {
  message: Schema.String
}) {}

/** A release list as read, verified, and the address it was read from, which the database's URL is read against. */
export interface Release {
  readonly list: ReleaseList.ReleaseList
  readonly listUrl: URL
}

/**
 * Why the step fetched nothing, where that is no failure: no build's
 * database is the one to fetch, or the database is the user's own.
 *
 * - `OwnFile`: a setting names the database, a file the user keeps.
 * - `NamedBrowser`: a setting names a browser other than the build this
 *   release runs by default, and the caller made none the default, so no
 *   build's database stands for the browser `xrio` runs.
 * - `BuildsUnreadable`: the build this release runs by default cannot be
 *   read, as `BrowserBuilds.current`'s `message` says.
 * - `NoBuild`: no build is installed for this release.
 * - `UnknownIdentifier`: the identifier of the build installed, of
 *   `version`, is not known, as of one installed before identifiers were
 *   recorded or whose folder's record names another, so no entry of the
 *   list can be matched to it.
 * - `NotPinned`: the build is the one this release pins, of `version`, and
 *   the pin names no database for it, as one made from a list that gives
 *   none.
 * - `Replaced`: the caller took the step for the build this release pins,
 *   and the default is another, of `version`, as another command made it
 *   meanwhile, whose database is that command's to fetch.
 */
export type Skip =
  | { readonly _tag: "OwnFile" }
  | { readonly _tag: "NamedBrowser" }
  | { readonly _tag: "BuildsUnreadable"; readonly message: string }
  | { readonly _tag: "NoBuild" }
  | { readonly _tag: "UnknownIdentifier"; readonly version: string }
  | { readonly _tag: "NotPinned"; readonly version: string }
  | { readonly _tag: "Replaced"; readonly version: string }

/**
 * What the step did, for the database at `file`, the setting's default place:
 *
 * - `Fetched`: it put the database of the build of `version` in place,
 *   built at `buildEpoch`, in whole seconds since 1970 UTC.
 * - `AsNew`: the database there, built at `buildEpoch`, is as new as that
 *   build's, and was kept.
 * - `Skipped`: it fetched nothing, and `why` (`Skip`).
 * - `Failed`: it could not fetch the database, `why` in words, and the file
 *   there before, if any, is as it was.
 */
export type Step =
  | Done<"Fetched">
  | Done<"AsNew">
  | { readonly _tag: "Skipped"; readonly why: Skip }
  | { readonly _tag: "Failed"; readonly file: string; readonly why: string }

/** A database the step put in place, or kept as new (`Step`). */
interface Done<Tag extends "Fetched" | "AsNew"> {
  readonly _tag: Tag
  readonly file: string
  readonly version: string
  readonly buildEpoch: number
}

/** The build this release pins, by its version and the identifier of this platform's build, with the pin's database. */
export interface Pinned {
  readonly version: string
  readonly build: string
  /** The database the pin names for it, none where the pin names none. */
  readonly database: PinnedBuild.PinnedDatabase | undefined
}

/** `path` as the system resolves it, links followed, or none where it cannot be resolved. */
const resolvedPath = (path: string) =>
  Effect.tryPromise(() => realpath(path)).pipe(Effect.option, Effect.map(Option.getOrUndefined))

const skipped = (why: Skip): Step => ({ _tag: "Skipped", why })

/**
 * Takes the database's step for the settings' database `setting`. Where a
 * setting names the database, the file is the user's own and left alone.
 * Otherwise it finds the build this release runs by default in `directory`
 * (`BrowserBuilds.current`), by its version and identifier, and fetches the
 * database the list `release` gives that build
 * (`ReleaseList.locationDatabaseOf`) into the setting's default place,
 * unless the database there is as new (`LocationDatabaseFetch.fetchInto`).
 *
 * `namedBrowser` is the file of the browser a setting names, given only
 * where the caller made no build the default: the step resolves it as the
 * system does, links followed, and fetches nothing unless it is the default
 * build's own executable, which then stands for it. `pinned` is the build
 * this release pins, given where the step is taken for it alone: where the
 * default, as the step reads it first, is another build, it fetches nothing
 * (`Replaced`); otherwise the database there is judged against the pin's
 * build time before the list is read (`LocationDatabaseFetch.asNewAt`), so
 * that a database as new needs no list, a pin that names no database skips
 * the step, and the list's must be the pin's
 * (`PinnedBuild.isPinnedDatabase`) before anything of it is downloaded.
 * `release` is read only where the step needs the list, at most once; its
 * failure is the step's.
 *
 * It never fails: what went wrong is its `Failed` result, and the file
 * there before is as it was.
 */
export const take = Effect.fn("LocationDatabaseStep.take")(function*<R>(input: {
  readonly setting: Pick<Reads["locationDatabase"], "source" | "value">
  readonly directory: string
  readonly runnable: ReleaseList.Runnable
  readonly platform: string
  readonly namedBrowser: string | undefined
  readonly pinned?: Pinned | undefined
  readonly release: Effect.Effect<Release, ReleaseListNotRead, R>
}) {
  const { setting } = input
  if (setting.source._tag !== "Default") return skipped({ _tag: "OwnFile" })
  const file = setting.value
  const now = yield* BrowserBuilds.current(input.directory, input.runnable).pipe(Effect.result)
  const found = Result.isSuccess(now) ? Option.getOrUndefined(now.success) : undefined
  // A setting may name the default build's own executable, which then stands for it.
  if (
    input.namedBrowser !== undefined
    && (found === undefined || (yield* resolvedPath(input.namedBrowser)) !== found.executablePath)
  ) {
    return skipped({ _tag: "NamedBrowser" })
  }
  if (Result.isFailure(now)) return skipped({ _tag: "BuildsUnreadable", message: now.failure.message })
  if (found === undefined) return skipped({ _tag: "NoBuild" })
  const { build, version } = found
  if (build === undefined) return skipped({ _tag: "UnknownIdentifier", version })
  const failed = (why: string): Step => ({ _tag: "Failed", file, why })
  const done = <Tag extends "Fetched" | "AsNew">(_tag: Tag, buildEpoch: number): Done<Tag> => ({
    _tag,
    file,
    version,
    buildEpoch
  })
  const { pinned } = input
  if (pinned !== undefined) {
    // Another command made another build the default meanwhile: the step is for the pinned build alone.
    if (pinned.version !== version || pinned.build !== build) return skipped({ _tag: "Replaced", version })
    if (pinned.database === undefined) return skipped({ _tag: "NotPinned", version })
    const before = yield* LocationDatabaseFetch.asNewAt(file, pinned.database.buildEpoch).pipe(Effect.result)
    if (Result.isFailure(before)) return failed(before.failure.message)
    if (Option.isSome(before.success)) return done("AsNew", before.success.value)
  }
  const release = yield* input.release.pipe(Effect.result)
  if (Result.isFailure(release)) return failed(release.failure.message)
  const { list, listUrl } = release.success
  const usable = ReleaseList.locationDatabaseOf(list, listUrl, version, build, input.platform)
  if (Result.isFailure(usable)) return failed(usable.failure)
  const { database } = usable.success
  if (pinned?.database !== undefined && !PinnedBuild.isPinnedDatabase(database, pinned.database)) {
    return failed("the release list gives its build another location database than the one this release pins")
  }
  const outcome = yield* LocationDatabaseFetch.fetchInto(file, usable.success, listUrl).pipe(Effect.result)
  if (Result.isFailure(outcome)) return failed(outcome.failure.message)
  return done(outcome.success._tag === "Installed" ? "Fetched" : "AsNew", outcome.success.buildEpoch)
})
