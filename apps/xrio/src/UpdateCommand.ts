// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `xrio update`: updates `xrio`, with the Engine it bundles, to the newest
 * release the npm registry gives, and then the build of Xrio Browser that
 * release pins, in that order, by the way `xrio` was installed
 * (`Installation`). It reads the registry only as it runs
 * (`NpmRegistry`), and changes nothing where it cannot do the whole of the
 * package's step: it says the command to run instead, and never runs sudo.
 */
import { Effect, Option, Stream } from "effect"
import { Command, Flag } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { randomUUID } from "node:crypto"
import semver from "semver"
import { configFlag } from "./ConfigFile.ts"
import * as EngineCommands from "./EngineCommands.ts"
import { packageNotUpdated, usageError } from "./ExitCode.ts"
import * as Installation from "./Installation.ts"
import * as NpmRegistry from "./NpmRegistry.ts"
import { CommandLine, failToStart, jsonLine, writeError, writeOutput, writeOwnOutput } from "./Output.ts"
import * as PinnedBuild from "./PinnedBuild.ts"
import { readSettings, type SettingsFlags, settingsFlags, valuesOf } from "./Settings.ts"
import * as SkillCommand from "./SkillCommand.ts"

/** The flags `xrio update` reads itself, which it does not give the commands it runs. */
const ownFlags: ReadonlySet<string> = new Set(["check", "json", "browser-only"])

/**
 * The words of `args`, `xrio`'s command line, that `xrio update` gives the
 * new release's `xrio browser install`: those after `update`, but for its
 * own flags (`ownFlags`), in either form, `--name` or `--name=value`, and
 * negated, so that the settings it was given, as `--state-directory`, are
 * the ones that command reads.
 */
const forwarded = (args: ReadonlyArray<string>) =>
  args.slice(args.indexOf("update") + 1).filter((arg) => {
    const name = arg.startsWith("--") ? arg.slice(2).split("=")[0] ?? "" : ""
    return !ownFlags.has(name) && !ownFlags.has(name.replace(/^no-/u, ""))
  })

/** `word` as a POSIX shell reads it back: as it is where it holds nothing the shell reads, otherwise quoted. */
const quoted = (word: string) => /^[\w./:@=+-]+$/u.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`

/**
 * The command a person runs to install `version` for `installation`, as
 * `xrio update` would: npm by its name for a global install, run as the
 * shell finds it, and for the install script's prefix the Node and npm
 * `xrio update` runs, by their paths; then `xrio browser install`.
 */
const manualCommand = (
  installation: Exclude<Installation.Installation, { readonly _tag: "Unknown" }>,
  tools: Installation.Tools,
  version: string
) => {
  const npm = installation._tag === "Script" ? [tools.node, tools.npm] : ["npm"]
  const words = [...npm, ...Installation.installArguments(installation, version)].map(quoted).join(" ")
  return `${words} && xrio browser install`
}

/** What `xrio update` writes with `--json`, under `data`. */
interface Report {
  /** This release's version. */
  readonly version: string
  /** The version the registry gives as `latest`, where it was read. */
  readonly latest: string | null
  /** Whether it updated the package. */
  readonly updated: boolean
  readonly browser: {
    /** The version of the build of Xrio Browser this release pins, where it pins one. */
    readonly version: string | null
    /** The version of the build the latest release pins, where it is newer and pins one. */
    readonly latest: string | null
  }
  /** The tools whose skill file it wrote again, by the names `xrio skill install --tool` takes. */
  readonly skillFiles: ReadonlyArray<string>
}

/** The lines of `stream`, a command's output, each written by `write`. */
const lines = <E, R>(stream: Stream.Stream<Uint8Array, unknown>, write: (line: string) => Effect.Effect<void, E, R>) =>
  stream.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(write))

/**
 * Runs the `xrio` command at `entry` on `node` with `args`, its standard
 * output written line by line to this command's, or with `json` to its
 * standard error, so that what `--json` writes to standard output stays one
 * envelope, and its standard error to this command's: its exit code, or none
 * where it could not run.
 */
const runXrio = Effect.fn("UpdateCommand.runXrio")(function*(
  node: string,
  entry: string,
  args: ReadonlyArray<string>,
  json: boolean
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* spawner.spawn(ChildProcess.make(node, [entry, ...args], { stdin: "ignore" }))
    const [, , exitCode] = yield* Effect.all(
      [lines(handle.stdout, json ? writeError : writeOutput), lines(handle.stderr, writeError), handle.exitCode],
      { concurrency: 3 }
    )
    return Option.some(exitCode)
  })).pipe(Effect.catch(() => Effect.succeed(Option.none<number>())))
})

/** What `--json` writes once the command has done what it says: the envelope with `report`. */
const reported = (report: Report, requestId: string) => writeOutput(jsonLine({ data: report, meta: { requestId } }))

/** What `xrio update` was given, as its handler reads it. */
interface UpdateInput {
  readonly check: boolean
  readonly json: boolean
  readonly browserOnly: boolean
  readonly config: Option.Option<string>
  readonly settings: SettingsFlags
}

/**
 * `xrio update`'s handler, in its order: it reads the release the npm
 * registry gives as `latest` (`NpmRegistry.latest`), and where that is
 * newer than this one, the build of Xrio Browser it pins, from its package
 * (`NpmRegistry.pinOf`); with `--check`, it says what it found there and
 * changes nothing. Otherwise it tells how `xrio` was installed
 * (`Installation.find`), and where it cannot tell, or npm would need
 * privileges this user lacks (`Installation.writable`), it changes nothing:
 * it says the command to run and ends with `packageNotUpdated`. Then it
 * stops the Engine on the state directory the settings name, as `xrio stop`
 * does (`EngineCommands.stopOn`), and says so, ending with `xrio stop`'s
 * code where it cannot; installs the new release with npm, as it was
 * installed, on the Node `xrio` runs on, and where npm is refused for
 * privileges, says the command to run; runs the new release's `xrio browser
 * install`, which installs the build it pins, with the settings' flags it
 * was given; writes again each skill file of this user's that `xrio skill
 * install` wrote and no one has changed since
 * (`SkillCommand.writtenForUser`), by the new release's `xrio skill
 * install`; and says what it updated, from which version to which. A step
 * of the new release that fails ends it with that step's code, the package
 * updated, and names the command to run again. With `--browser-only`, it
 * runs this release's `xrio browser install` alone, reading nothing from the
 * registry.
 */
const runUpdate = Effect.fn("xrio.update")(function*(input: UpdateInput) {
  const requestId = randomUUID()
  const fail = (message: string, code: number) => failToStart(message, requestId, input.json, code)
  if (input.check && input.browserOnly) {
    return yield* fail("--check and --browser-only cannot be given together: give one", usageError)
  }
  const tools = yield* Installation.UpdateTools
  const settingsWords = forwarded(yield* CommandLine)
  const own = yield* Installation.commandOf(tools.packageRoot).pipe(
    Effect.catch((error) => fail(`This release of xrio cannot be read: ${error.message}`, packageNotUpdated))
  )
  const pinned = Option.getOrNull(
    Option.map(yield* PinnedBuild.read().pipe(Effect.option, Effect.map(Option.flatten)), (pin) => pin.version)
  )
  // What it says as it goes, on standard output, or with `--json` on standard error, beside the browser's install.
  const say = (line: string) => input.json ? writeError(line) : writeOwnOutput(line)
  /** Ends what it did: with `--json`, the envelope, with `fields`; otherwise `line`, where there is one. */
  const finish = (
    fields: Pick<Report, "latest" | "updated" | "skillFiles"> & { readonly pins: string | null },
    line: string | undefined
  ) =>
    input.json
      ? reported({
        version: own.version,
        latest: fields.latest,
        updated: fields.updated,
        browser: { version: pinned, latest: fields.pins },
        skillFiles: fields.skillFiles
      }, requestId)
      : line === undefined
      ? Effect.void
      : say(line)
  /** Runs `xrio <args>` of the release at `entry`, and ends the command where it fails, `before` its words. */
  const runOrEnd = (entry: string, args: ReadonlyArray<string>, before: string) =>
    Effect.gen(function*() {
      const code = yield* runXrio(tools.node, entry, args, input.json)
      if (Option.isSome(code) && code.value === 0) return undefined
      const named = `xrio ${args.slice(0, 2).join(" ")}`
      return yield* fail(
        `${before}${named} ${
          Option.isSome(code) ? `exited with code ${code.value}, saying why above` : "could not run"
        }: run ${named} once that is fixed`,
        Option.match(code, { onNone: () => packageNotUpdated, onSome: (exited) => exited })
      )
    })
  if (input.browserOnly) {
    yield* runOrEnd(own.entry, ["browser", "install", ...settingsWords], "")
    return yield* finish({ latest: null, updated: false, pins: null, skillFiles: [] }, undefined)
  }
  const latest = yield* NpmRegistry.latest().pipe(Effect.catch((error) => fail(error.message, packageNotUpdated)))
  const newer = semver.valid(latest.version) !== null && semver.valid(own.version) !== null
    && semver.gt(latest.version, own.version)
  if (!newer) {
    return yield* finish(
      { latest: latest.version, updated: false, pins: null, skillFiles: [] },
      `xrio ${own.version} is up to date: the npm registry gives ${latest.version} as the newest release`
    )
  }
  const pins = Option.getOrNull(
    Option.map(
      yield* NpmRegistry.pinOf(latest).pipe(Effect.catch((error) => fail(error.message, packageNotUpdated))),
      (pin) => pin.version
    )
  )
  if (input.check) {
    const browserWords = pins === null
      ? ""
      : `, which pins Xrio Browser ${pins}${pinned === null ? "" : ` where this one pins ${pinned}`}`
    return yield* finish(
      { latest: latest.version, updated: false, pins, skillFiles: [] },
      `xrio ${latest.version} is out, newer than this ${own.version}${browserWords}: xrio update installs it`
    )
  }
  const installation = yield* Installation.find(tools)
  if (installation._tag === "Unknown") {
    return yield* fail(
      `xrio ${latest.version} is out, and xrio cannot tell how it was installed: ${installation.why}. Nothing was `
        + `changed: update it the way it was installed, as with npm install --global ${NpmRegistry.packageName}@`
        + `${latest.version}, then run xrio browser install`,
      packageNotUpdated
    )
  }
  const manual = manualCommand(installation, tools, latest.version)
  const target = `${NpmRegistry.packageName}@${latest.version}`
  // Where npm needs privileges this user lacks, the command a user who has them runs.
  const needsPrivileges = fail(
    `npm needs privileges this user lacks to install ${target} in ${installation.prefix}, so xrio was not updated: `
      + `run, as a user who may, ${manual}`,
    packageNotUpdated
  )
  if (!(yield* Installation.writable(installation))) return yield* needsPrivileges
  const { reads } = yield* readSettings(input.config, input.settings, { resolveDefault: false }).pipe(
    Effect.catch((problem) => fail(problem.message, usageError))
  )
  const stopped = yield* EngineCommands.stopOn(valuesOf(reads).stateDirectory).pipe(
    Effect.catchTag("Ending", (error) => fail(`${error.message}. Nothing was updated`, error.code))
  )
  if (stopped._tag === "Stopped") yield* say(stopped.line)
  yield* say(`Installing ${target} with npm into ${installation.prefix}`)
  const npm = yield* Installation.npmOutput(tools, Installation.installArguments(installation, latest.version))
  // npm names a folder it may not write in by the system's code.
  if (npm.exitCode !== 0 && /\bE(?:ACCES|PERM)\b/u.test(npm.stderr)) return yield* needsPrivileges
  if (npm.exitCode !== 0) {
    const why = npm.stderr.trim().split("\n").slice(-3).join(" ").trim()
    return yield* fail(
      `npm could not install ${target}${why === "" ? "" : `: ${why}`}. Run ${manual}`,
      packageNotUpdated
    )
  }
  const installed = yield* Installation.commandOf(Installation.packageIn(installation.prefix)).pipe(
    Effect.filterOrFail(
      (found) => found.version === latest.version,
      (found) => new Installation.CommandUnread({ message: `npm installed ${found.version}` })
    ),
    Effect.catch((error) => fail(`npm did not install ${target}: ${error.message}. Run ${manual}`, packageNotUpdated))
  )
  const updatedWords = `xrio was updated from ${own.version} to ${latest.version}, but `
  yield* runOrEnd(installed.entry, ["browser", "install", ...settingsWords], updatedWords)
  const skillFiles = yield* SkillCommand.writtenForUser()
  for (const tool of skillFiles) {
    yield* runOrEnd(installed.entry, ["skill", "install", "--tool", tool], updatedWords)
  }
  return yield* finish(
    { latest: latest.version, updated: true, pins, skillFiles },
    `Updated xrio from ${own.version} to ${latest.version}${
      pins === null ? "" : `, and Xrio Browser to ${pins}, the build it pins`
    }${skillFiles.length === 0 ? "" : `, with the skill file for ${skillFiles.join(" and ")}`}`
  )
})

/** `xrio update`. */
export const updateCommand = Command.make("update", {
  check: Flag.Boolean("check").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Say whether the npm registry gives a newer release of xrio, and the build of Xrio Browser it pins, and change "
        + "nothing"
    )
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Write what it found and did as JSON, in the envelope, or the error as JSON")
  ),
  browserOnly: Flag.Boolean("browser-only").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Install the build of Xrio Browser this release pins, as xrio browser install does, and read nothing from the "
        + "npm registry"
    )
  ),
  config: configFlag,
  settings: settingsFlags
}, runUpdate).pipe(
  Command.withDescription(
    "Update xrio and the Engine it bundles to the newest release on the npm registry, by the way it was installed, "
      + "with npm, once the Engine on the state directory has stopped; then install the build of Xrio Browser that "
      + "release pins, and write again the skill files xrio skill install wrote. It reads the npm registry only as it "
      + "runs, never runs sudo, and where it cannot install the package, changes nothing and says the command to run"
  )
)
