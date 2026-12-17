// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `xrio browser version`: which build of Xrio Browser an Engine started with
 * these settings runs, and how it stands against the build this release of
 * `xrio` pins and the release list kept on the state directory. It reads
 * files alone: it starts no browser, asks no Engine and makes no request, so
 * that it answers offline and at once, and it opens the state directory's
 * database read-only (`VerifiedLists.newestReadOnly`).
 */
import { ReleaseList, SessionPool, VerifiedLists } from "@xrio-ai/engine"
import { Effect, Option, Result } from "effect"
import { Command, Flag } from "effect/cli"
import { randomUUID } from "node:crypto"
import { InvalidRequest } from "xrio-contract"
import * as BrowserBuilds from "./BrowserBuilds.ts"
import { configFlag } from "./ConfigFile.ts"
import { failWith, heldPath, jsonLine, type OwnLine, printableLine, writeOutput, writeOwnOutput } from "./Output.ts"
import * as PinnedBuild from "./PinnedBuild.ts"
import {
  browserDirectoryOf,
  browserFileOf,
  describeSource,
  nameTheBrowser,
  readSettings,
  type SettingsFlags,
  settingsFlags
} from "./Settings.ts"

/**
 * A build of Xrio Browser as `xrio browser version` names it: its version,
 * its build's identifier, and the release it came from (`releaseOf`), the
 * last two where they are known.
 */
interface Build {
  readonly version: string
  readonly build: string | undefined
  readonly release: string | undefined
}

/** The command `xrio browser version` names to make the browser the one it should be. */
type Next = "xrio browser install" | "xrio browser update"

/**
 * How the browser stands against the build this release pins: that build;
 * newer, as one `xrio browser update` installed; older; or another build of
 * the pinned version that the list kept here does not order against it, as
 * where no list is kept.
 */
type Standing = "pinned" | "newer" | "older" | "unknown"

/** What `xrio browser version` says of the browser these settings run (`judge`). */
interface Report {
  /** The browser's file, as `xrio browser path` writes it. */
  readonly path: string
  /** The words that name the setting that names the browser, as `--browser`; none for the build installed. */
  readonly namedBy: string | undefined
  /** The browser's build, where its files say it: none for a browser a setting names that has no build file. */
  readonly browser: Build | undefined
  /** The build this release pins for this platform; none for a release that pins none, as one run from a checkout. */
  readonly pinned: Build | undefined
  /** How the browser stands against `pinned`: none where either is none. */
  readonly standing: Standing | undefined
  /**
   * The newer security build of Xrio Browser this release runs, and newer
   * than the pinned one, that the release list kept here names
   * (`ReleaseList.nextBuild`), which `xrio browser update` installs: for the
   * build installed alone, since a setting naming a browser wins over any
   * build an update installs.
   */
  readonly newer: Build | undefined
  /** The command that makes the build installed the one it should be: none where it is, or where that is not known. */
  readonly next: Next | undefined
}

/**
 * The release a download at `url` is from, as a GitHub release names it: its
 * tag, the folder of `/releases/download/<tag>/<file>`, as the release list
 * of Xrio's own releases gives every download. None for a URL of another
 * form, as a list served elsewhere may give.
 */
export const releaseOf = (url: URL): string | undefined => {
  const tag = /\/releases\/download\/([^/]+)\/[^/]+$/u.exec(url.pathname)?.[1]
  if (tag === undefined) return undefined
  try {
    return decodeURIComponent(tag)
  } catch {
    return tag
  }
}

/** A release list kept on the state directory (`VerifiedLists.newestReadOnly`), with its URL. */
interface ListRead {
  readonly list: ReleaseList.ReleaseList
  readonly listUrl: URL
}

/** What `judge` compares: the browser, what this release pins and runs, and the list kept on the state directory. */
interface Judged {
  readonly path: string
  readonly namedBy: string | undefined
  /** The browser's version and identifier, and, for the build installed, its archive's SHA-256, each where known. */
  readonly browser: BrowserBuilds.Installed | undefined
  readonly pin: { readonly version: string; readonly download: PinnedBuild.PinnedDownload } | undefined
  readonly list: ListRead | undefined
  readonly runnable: ReleaseList.Runnable
  readonly platform: string
}

/**
 * What `xrio browser version` says of `judged.browser` (`Report`).
 *
 * The build installed is the pinned one by its version, identifier and
 * SHA-256, as `xrio browser install` judges it (`PinnedBuild.isPinned`); a
 * browser a setting names, whose archive's SHA-256 nothing records, by its
 * version and identifier. Otherwise it is newer or older by its version, or,
 * of the pinned version, by the order the list kept here gives that
 * version's builds, of a security build or not (`ReleaseList.buildsInOrder`),
 * as the list puts a rebuild before the build it replaces; where the list
 * orders neither before the other, as where none is kept, which is newer is
 * not known.
 *
 * For the build installed alone, the command named is `xrio browser update`
 * where the list names a newer security build than the browser that this
 * release runs and can install, and that is newer than the pinned build too,
 * so that following it never leaves the browser behind the pin, whatever the
 * browser's standing; otherwise `xrio browser install` where the browser is
 * older than the pinned build. None where the list names no such build and
 * the browser is the pinned build or newer, or which is newer is not known,
 * since installing the pinned build could then go back.
 */
const judge = (judged: Judged): Report => {
  const { browser, list, namedBy, path, pin, platform, runnable } = judged
  const release = (version: string, build: string | undefined) => listedRelease(list, version, build, platform)
  // Whether the build `later` of `version` is listed before `earlier`, of the same version, in the list kept here.
  const listedFirst = (version: string, later: string | undefined, earlier: string | undefined) =>
    list !== undefined &&
    ReleaseList.listedBefore(ReleaseList.buildsInOrder(list.list, platform, version), later, earlier)
  // Whether `build` is newer than the pinned build, by its version or, of the pinned version, by the list's order.
  const newerThanPin = (build: ReleaseList.KnownBuild) =>
    pin === undefined || ReleaseList.isNewer(build.version, pin.version)
    || (build.version === pin.version && listedFirst(pin.version, build.build, pin.download.build))
  const standing = ((): Standing | undefined => {
    if (browser === undefined || pin === undefined) return undefined
    const isPinned = namedBy === undefined
      ? PinnedBuild.isPinned(browser, pin.version, pin.download)
      : browser.version === pin.version && browser.build === pin.download.build
    if (isPinned) return "pinned"
    if (newerThanPin(browser)) return "newer"
    if (ReleaseList.isNewer(pin.version, browser.version)) return "older"
    return listedFirst(pin.version, pin.download.build, browser.build) ? "older" : "unknown"
  })()
  const newer = namedBy !== undefined || browser === undefined || list === undefined
    ? undefined
    : Option.getOrUndefined(
      Option.filter(Option.fromNullishOr(newerIn(list, browser, runnable, platform)), newerThanPin)
    )
  const next: Next | undefined = namedBy !== undefined
    ? undefined
    : newer !== undefined
    ? "xrio browser update"
    : standing === "older"
    ? "xrio browser install"
    : undefined
  return {
    path,
    namedBy,
    browser: browser === undefined
      ? undefined
      : { version: browser.version, build: browser.build, release: release(browser.version, browser.build) },
    pinned: pin === undefined ? undefined : {
      version: pin.version,
      build: pin.download.build,
      release: release(pin.version, pin.download.build)
    },
    standing,
    newer: newer === undefined ? undefined : { ...newer, release: release(newer.version, newer.build) },
    next
  }
}

/** The release that the download for `platform` of the build `build` of `version` is from in `read`, if any. */
const listedRelease = (read: ListRead | undefined, version: string, build: string | undefined, platform: string) => {
  if (read === undefined || build === undefined) return undefined
  const usable = ReleaseList.downloadOfBuild(read.list, read.listUrl, version, build, platform)
  return Result.isSuccess(usable) ? releaseOf(usable.success.url) : undefined
}

/**
 * The newer security build `read` names for `running`, as the release
 * check and `xrio browser update` choose it (`ReleaseList.nextBuild`), where
 * the update can install it.
 */
const newerIn = (
  read: ListRead,
  running: BrowserBuilds.Installed,
  runnable: ReleaseList.Runnable,
  platform: string
): ReleaseList.KnownBuild | undefined => {
  const found = ReleaseList.foundIn(read.list, read.listUrl, platform, runnable.personaSchema)
  const next = ReleaseList.nextBuild(found, { version: running.version, build: running.build }, runnable)
  return next === undefined || next._tag === "NeedsRelease" || !next.installable
    ? undefined
    : { version: next.version, build: next.build }
}

/** `build` in words: its version, the release it came from and its identifier, each where known. */
const described = (build: Build) =>
  `Xrio Browser ${build.version}${build.release === undefined ? "" : `, from ${build.release}`}${
    build.build === undefined ? "" : ` (build ${build.build})`
  }`

/**
 * The line that says how the browser of `report` stands against the build
 * this release pins, with the command that installs that build where the
 * report names it.
 */
const standingLine = (report: Report): string => {
  const { pinned, standing } = report
  if (pinned === undefined || standing === undefined) return "This release of xrio pins no build for this platform"
  const lines: Record<Standing, string> = {
    pinned: "It is the build this release of xrio pins",
    newer: `It is newer than the build this release of xrio pins, ${described(pinned)}`,
    older: `It is older than the build this release of xrio pins, ${described(pinned)}${
      report.next === "xrio browser install" ? ": xrio browser install installs it" : ""
    }`,
    unknown: report.browser?.build === undefined
      ? `It is of the version this release of xrio pins, ${described(pinned)}, and which build it is cannot be told`
      : `It is another build of the version this release of xrio pins, ${described(pinned)}, and the release `
        + "list kept here does not say which of the two is newer"
  }
  return lines[standing]
}

/**
 * The lines `xrio browser version` writes of `report`, the browser's path
 * held (`heldPath`) on `platform`, this process's by default: what the
 * browser is; how it stands against the build this release pins; and the
 * newer security build the list kept here names, where there is one.
 */
const reportLines = (report: Report, platform?: NodeJS.Platform): ReadonlyArray<OwnLine> => {
  const at = heldPath(report.path, platform, printableLine(report.path))
  const { browser, namedBy } = report
  if (browser === undefined) {
    return [[
      "The browser at ",
      at,
      `, which ${namedBy ?? "a setting"} names, is not a build xrio installed, and has no file that names its build; `
      + "xrio status names the version of the browser a running Engine runs"
    ]]
  }
  const first: OwnLine = [
    `${described(browser)}, at `,
    at,
    namedBy === undefined ? "" : `, which ${namedBy} names: not a build xrio installed`
  ]
  const newer = report.newer === undefined
    ? []
    : [
      `The release list kept here names a newer security build, ${
        described(report.newer)
      }: xrio browser update installs it`
    ]
  return [first, standingLine(report), ...newer]
}

/** `build` as `--json` writes it, each field it does not know as null. */
const buildJson = (build: Build | undefined) =>
  build === undefined
    ? null
    : { version: build.version, build: build.build ?? null, release: build.release ?? null }

/**
 * `report` as `--json` writes it in the envelope's `data`: the browser's
 * path, whether it is the build installed, its version, build and release,
 * each null where unknown, the pinned build, how the browser stands against
 * it, the newer build the list kept here names, and the command to run.
 */
const reportJson = (report: Report) => ({
  path: report.path,
  installed: report.namedBy === undefined,
  version: report.browser?.version ?? null,
  build: report.browser?.build ?? null,
  release: report.browser?.release ?? null,
  pinned: buildJson(report.pinned),
  standing: report.standing ?? null,
  newer: buildJson(report.newer),
  next: report.next ?? null
})

/**
 * `xrio browser version`'s handler: says which build of Xrio Browser an
 * Engine started with these settings runs (`judge`, `reportLines`), as one
 * line for each of what it is, how it stands against the build this release
 * pins (`PinnedBuild`), and the newer security build the release list kept
 * on the state directory names, or with `--json` in the envelope
 * (`reportJson`). The browser is the one a setting names, read from the file
 * that names its build beside it (`SessionPool.builtAs`), or else the build
 * `xrio browser install` or `update` made the default for this release, read
 * from the default file (`BrowserBuilds.current`). The release each build
 * came from and the newer build are read from the list this release's keys
 * verify among those kept there for the release list these settings name,
 * the greatest, which the browser commands go by, read from the database
 * opened read-only, which SQLite may give its shared memory and an empty log
 * (`VerifiedLists.newestReadOnly`). It starts, looks for and asks nothing,
 * and reads no list over the network. With no browser named and none
 * installed, or a setting or a default build that cannot be used, it ends as
 * an invalid request, code 2, as `xrio browser path` does; a pin that cannot
 * be read is taken as none.
 */
const runVersion = Effect.fn("xrio.browser.version")(function*(input: {
  readonly json: boolean
  readonly config: Option.Option<string>
  readonly settings: SettingsFlags
}) {
  const requestId = randomUUID()
  const refuse = (message: string) => failWith(new InvalidRequest({ message }), requestId, input.json)
  // Read as `xrio browser path` reads them, the default build resolved, so that a setting that command refuses, as a
  // browser directory given as a junction on Windows, is refused here too.
  const { reads } = yield* readSettings(input.config, input.settings).pipe(
    Effect.catch((problem) => refuse(problem.message))
  )
  const platform = ReleaseList.thisPlatform()
  const runnable = yield* SessionPool.runnableBuilds().pipe(
    Effect.catch((error) => refuse(BrowserBuilds.ownLibraryUnreadable(error)))
  )
  const named = reads.browser.source._tag === "Default" ? Option.none<string>() : reads.browser.value
  const found = Option.isSome(named)
    ? yield* Effect.gen(function*() {
      const path = yield* browserFileOf(named.value).pipe(Effect.catch((problem) => refuse(problem.message)))
      const built = yield* SessionPool.builtAs(path)
      return {
        path,
        namedBy: describeSource(reads.browser.names, reads.browser.source),
        browser: built === undefined ? undefined : { ...built, sha256: undefined }
      }
    })
    : yield* Effect.gen(function*() {
      const directory = yield* browserDirectoryOf(reads.browserDirectory.value).pipe(
        Effect.catch((problem) => refuse(problem.message))
      )
      const installed = yield* BrowserBuilds.current(directory, runnable, platform).pipe(
        Effect.catch((problem) => refuse(problem.message))
      )
      if (Option.isNone(installed)) return yield* refuse(nameTheBrowser)
      const { build, executablePath, sha256, version } = installed.value
      return { path: executablePath, namedBy: undefined, browser: { version, build, sha256 } }
    })
  const pin = yield* PinnedBuild.read().pipe(Effect.orElseSucceed(() => Option.none<PinnedBuild.PinnedBuild>()))
  const download = Option.isSome(pin) ? PinnedBuild.pinnedFor(pin.value, platform) : undefined
  const address = reads.releaseList.value
  const kept = yield* VerifiedLists.newestReadOnly(reads.stateDirectory.value, address)
  const report = judge({
    ...found,
    pin: Option.isSome(pin) && download !== undefined ? { version: pin.value.version, download } : undefined,
    list: Option.getOrUndefined(Option.map(kept, ({ list }): ListRead => ({ list, listUrl: new URL(address) }))),
    runnable,
    platform
  })
  if (input.json) return yield* writeOutput(jsonLine({ data: reportJson(report), meta: { requestId } }))
  return yield* Effect.forEach(reportLines(report), writeOwnOutput, { discard: true })
})

/** `xrio browser version`. */
export const versionCommand = Command.make("version", {
  json: Flag.Boolean("json").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Write what it says as JSON, in the envelope, or the error as JSON")
  ),
  config: configFlag,
  settings: settingsFlags
}, runVersion).pipe(
  Command.withDescription(
    "Say which build of Xrio Browser an Engine started with these settings runs, the release it came from, whether "
      + "it is the build this release of xrio pins, and the command that installs the one it should be; it reads "
      + "files alone, asks no running Engine and makes no request"
  )
)
