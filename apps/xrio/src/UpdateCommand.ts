// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `xrio update`: updates `xrio`, with the Engine it bundles, to the newest
 * release the npm registry gives, and then the build of Xrio Browser that
 * release pins, in that order, by the way `xrio` was installed
 * (`Installation`). It reads the registry only as it runs
 * (`NpmRegistry`), and changes nothing where it cannot do the whole of the
 * package's step: it says the command to run instead, and never runs sudo.
 */
import { Config, Effect, FileSystem, Option, Path, Stream } from "effect"
import { Command, Flag } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { randomUUID } from "node:crypto"
import semver from "semver"
import { InvalidRequest } from "xrio-contract"
import { configFlag, Place } from "./ConfigFile.ts"
import * as EngineCommands from "./EngineCommands.ts"
import { packageNotUpdated, usageError } from "./ExitCode.ts"
import * as Installation from "./Installation.ts"
import { NodeVersion, refusalOf, skipVariable } from "./NodeRelease.ts"
import * as NpmRegistry from "./NpmRegistry.ts"
import {
  booleanWords,
  CommandLine,
  failToStart,
  failWith,
  jsonLine,
  writeError,
  writeOutput,
  writeOwnOutput
} from "./Output.ts"
import * as PinnedBuild from "./PinnedBuild.ts"
import { readSettings, type SettingsFlags, settingsFlags, valuesOf } from "./Settings.ts"
import * as SkillCommand from "./SkillCommand.ts"

/** The flags `xrio update` reads itself, which it does not give the commands it runs. */
const ownFlags: ReadonlySet<string> = new Set(["check", "json", "browser-only"])

/** The name of the flag `arg` gives, `--name` or `--name=value`, without a `no-` before it, or none for a word. */
const flagName = (arg: string) => arg.startsWith("--") ? (arg.slice(2).split("=")[0] ?? "").replace(/^no-/u, "") : ""

/**
 * The words of `args`, `xrio`'s command line, that `xrio update` gives the
 * new release's `xrio browser install`: those after `update`, but for its
 * own flags (`ownFlags`), in either form, `--name` or `--name=value`, and
 * negated, with the Boolean word the parser takes as such a flag's value
 * where one follows it (`booleanWords`), so that the settings it was given,
 * as `--state-directory`, are the ones that command reads.
 */
const forwarded = (args: ReadonlyArray<string>) => {
  const words: Array<string> = []
  const after = args.slice(args.indexOf("update") + 1)
  for (let index = 0; index < after.length; index++) {
    const arg = after[index] ?? ""
    if (!ownFlags.has(flagName(arg))) {
      words.push(arg)
      continue
    }
    if (!arg.includes("=") && booleanWords.has(after[index + 1] ?? "")) index++
  }
  return words
}

/** `word` as a POSIX shell reads it back: as it is where it holds nothing the shell reads, otherwise quoted. */
export const quoted = (word: string) => /^[\w./:@=+-]+$/u.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`

/**
 * The shell a person pastes a command `xrio update` prints into: a POSIX
 * shell off Windows; on Windows, PowerShell for an install script's
 * install whose command is `xrio.exe`, which the script's PowerShell line
 * made, and Command Prompt for any other, a script's `xrio.cmd` among
 * them, since PowerShell passes a batch file a word with no space
 * unquoted, and cmd.exe would read an `&` in it as the command's end; and
 * npm's own commands run there, since Windows' default execution policy
 * refuses npm's PowerShell scripts.
 */
export type Shell = "posix" | "powershell" | "cmd"

/**
 * The shell for the commands printed for `installation`, as
 * `Installation.find` gives it, or none where it is not known, on
 * `platform`.
 */
export const shellFor = (
  installation: { readonly _tag: string; readonly launcher?: string } | undefined,
  platform: NodeJS.Platform = process.platform
): Shell =>
  platform !== "win32"
    ? "posix"
    : installation?._tag === "Script" && installation.launcher?.toLowerCase().endsWith(".exe") === true
    ? "powershell"
    : "cmd"

/**
 * `word` written for a Windows shell so that it reaches the program as it
 * is once the line a failed step's message holds has been through
 * `Output.printableLine`, which doubles a backslash before another one or
 * a `u`, so that its escapes read back whole:
 * - A network share's two leading backslashes, the word's own or its
 *   value's after `--<flag>=`, are written as slashes, which Windows reads
 *   as the same share, since three backslashes there would name a folder
 *   on the current drive. A device or extended path, `\\.\` or `\\?\`, is
 *   left as it is: Windows reads those only with backslashes.
 * - Where it goes `inQuotes`, the backslashes it ends with are not left
 *   before the closing quote: Windows' own reading of a command line, which
 *   Node's follows, takes `\"` for a quote in the word, and the doubling
 *   that would escape it is tripled by the renderer. A URL's are written as
 *   slashes where the URL parser reads it the same so (`urlWithSlashes`);
 *   any other value's are dropped. A folder is named alike with or without
 *   them, a file's name that ends in one is refused either way, and a
 *   drive's root, `D:\`, never needs quotes.
 * A backslash before a `u` inside a path is doubled by the renderer, and
 * Windows reads the doubled separator as one, so it is left to it.
 */
const windowsWord = (word: string, inQuotes: boolean) => {
  const flag = /^(--[^=]+=)(.*)$/su.exec(word)
  const head = flag?.[1] ?? ""
  const value = (flag?.[2] ?? word).replace(/^\\\\(?![.?]\\)/u, "//")
  return head + (inQuotes ? urlWithSlashes(value) ?? value.replace(/\\+$/u, "") : value)
}

/**
 * `value`, where it is a URL, a scheme of two letters or more and what the
 * URL parser reads, with the backslashes it ends with written as slashes,
 * where the parser reads it as the same URL so, as it reads a backslash in
 * an http or https URL's path; or as it is, where it would read another
 * URL, as for a backslash that ends a query or a fragment, which then
 * stays before the closing quote (a stated limit: no URL a setting of
 * Xrio's takes has a reason to end so). None where it is no URL, as a
 * drive's path, whose one letter is no scheme.
 */
const urlWithSlashes = (value: string) => {
  if (!/^[A-Za-z][A-Za-z0-9+.-]+:/u.test(value) || !URL.canParse(value)) return undefined
  const slashes = value.replace(/\\+$/u, (run) => "/".repeat(run.length))
  return URL.canParse(slashes) && new URL(slashes).href === new URL(value).href ? slashes : value
}

/**
 * `word` as PowerShell reads it back as one argument: as it is where it
 * holds nothing PowerShell reads, and starts with no `@`, which would splat
 * it; otherwise in single quotes, each single quote in it doubled,
 * PowerShell's typographic ones among them, which it reads as the same.
 * Either way written for Windows as `windowsWord` says.
 */
const powerShellQuoted = (word: string) =>
  /^[\w./\\:=+-][\w./\\:@=+-]*$/u.test(word)
    ? windowsWord(word, false)
    : `'${windowsWord(word, true).replaceAll(/['\u2018\u2019\u201A\u201B]/gu, "$&$&")}'`

/**
 * `word` as Command Prompt reads it back as one argument: as it is where it
 * holds nothing Command Prompt reads, otherwise in double quotes; either way
 * written for Windows as `windowsWord` says. Command Prompt has no way to
 * quote a `"` or a `%` in a word, which no path or setting `xrio update`
 * prints holds in practice, so those are left as they are.
 */
const cmdQuoted = (word: string) =>
  /^[\w./\\:@=+-]+$/u.test(word) ? windowsWord(word, false) : `"${windowsWord(word, true)}"`

/**
 * The words that ask a person to run a command written for `shell`:
 * `run`, and on Windows the shell's name, so that the command is pasted
 * where it runs whichever shell `xrio update` was run from.
 */
export const runIn = (shell: Shell) =>
  shell === "posix" ? "run" : shell === "powershell" ? "run in PowerShell" : "run in Command Prompt"

/**
 * `words`, a program and its arguments, as a person types them into
 * `shell`. In PowerShell, a program named in quotes runs only after `&`:
 * a quoted word alone is a string, and the words after it an error.
 */
export const commandLine = (shell: Shell, words: ReadonlyArray<string>) => {
  const each = shell === "posix" ? quoted : shell === "powershell" ? powerShellQuoted : cmdQuoted
  const line = words.map(each).join(" ")
  return shell === "powershell" && line.startsWith("'") ? `& ${line}` : line
}

/**
 * `<launcher> <command>` with `words` after it, as a person types it into
 * `shell`: `launcher` is `xrio` where not given.
 */
const xrioCommand = (shell: Shell, command: string, words: ReadonlyArray<string>, launcher = "xrio") =>
  commandLine(shell, [launcher, ...command.split(" "), ...words])

/**
 * The npm command a person runs to install `version` for `installation`,
 * as `xrio update` would, into the prefix it was found in: npm by its name
 * for a global install, run as the shell finds it, and for the install
 * script's prefix the Node and npm `xrio update` runs, by their paths, as
 * a person types it into `shell`.
 */
const npmCommand = (
  shell: Shell,
  installation: Installation.Updatable,
  tools: Installation.Tools,
  version: string
) => {
  const npm = installation._tag === "Script" ? [tools.node, tools.npm] : ["npm"]
  return commandLine(shell, [
    ...npm,
    ...Installation.installArguments(installation, `${NpmRegistry.packageName}@${version}`)
  ])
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
  /** The skill files it wrote again: each by its tool, as `xrio skill install --tool` names it, and its place. */
  readonly skillFiles: ReadonlyArray<SkillCommand.WrittenSkill>
}

/** The lines of `stream`, a command's output, each written by `write`. */
const lines = <E, R>(stream: Stream.Stream<Uint8Array, unknown>, write: (line: string) => Effect.Effect<void, E, R>) =>
  stream.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(write))

/**
 * Runs the `xrio` command at `entry` on `node` with `args`, in `cwd`, its
 * standard output written line by line to this command's, or with `json`
 * to its standard error, so that what `--json` writes to standard output
 * stays one envelope, and its standard error to this command's: its exit
 * code, or none where it could not run.
 */
const runXrio = Effect.fn("UpdateCommand.runXrio")(function*(
  node: string,
  entry: string,
  args: ReadonlyArray<string>,
  options: { readonly json: boolean; readonly cwd: string }
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* spawner.spawn(
      ChildProcess.make(node, [entry, ...args], { stdin: "ignore", cwd: options.cwd })
    )
    const [, , exitCode] = yield* Effect.all(
      [
        lines(handle.stdout, options.json ? writeError : writeOutput),
        lines(handle.stderr, writeError),
        handle.exitCode
      ],
      { concurrency: 3 }
    )
    return Option.some(exitCode)
  })).pipe(Effect.catch(() => Effect.succeed(Option.none<number>())))
})

/**
 * Installs `packed`, the package of `version` that `NpmRegistry.download`
 * verified, for `installation`, with the npm of `tools`: from a file of its
 * own in a new folder, removed after, so that npm installs the bytes whose
 * SHA-512 was checked, whatever registry it would read itself. Gives what
 * npm gives (`Installation.npmOutput`).
 */
const installVerified = Effect.fn("UpdateCommand.installVerified")(
  function*(
    installation: Installation.Updatable,
    tools: Installation.Tools,
    version: string,
    packed: Uint8Array
  ) {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "xrio-update-" })
    const file = path.join(folder, `${NpmRegistry.packageName}-${version}.tgz`)
    yield* fileSystem.writeFile(file, packed, { mode: 0o600 })
    return yield* Installation.npmOutput(tools, Installation.installArguments(installation, file))
  },
  Effect.scoped,
  Effect.catchTag(
    "PlatformError",
    (error) => Effect.succeed({ stdout: undefined, stderr: error.message, exitCode: undefined })
  )
)

/** What `xrio update` was given, as its handler reads it. */
interface UpdateInput {
  readonly check: boolean
  readonly json: boolean
  readonly browserOnly: boolean
  readonly config: Option.Option<string>
  readonly settings: SettingsFlags
}

/** What `--json` writes once the command has done what it says: the envelope with `report`. */
const reported = (report: Report, requestId: string) => writeOutput(jsonLine({ data: report, meta: { requestId } }))

/**
 * `xrio update`'s handler, in its order: it reads the release the npm
 * registry gives as `latest` (`NpmRegistry.latest`), and where that is
 * newer than this one, its package (`NpmRegistry.download`), verified by
 * the registry's SHA-512, and the build of Xrio Browser it pins
 * (`NpmRegistry.pinIn`); with `--check`, it says what it found there, and
 * where that release's `engines.node` leaves out the Node this runs on,
 * and `XRIO_SKIP_NODE_CHECK` is not true, that too, and changes nothing.
 * Without it, where the Node is left out so, it changes nothing either,
 * since the new release would refuse to run. Otherwise it finds npm
 * (`Installation.withNpm`) and tells
 * how `xrio` was installed (`Installation.find`); run through npx, it names
 * the npx command for the new release; where it cannot tell, or npm would write in a
 * folder this user may not (`Installation.unwritable`), it changes nothing:
 * it says the commands to run, the Engine's stop first, each `xrio` command
 * by the install script's own command in its `bin` where it installed it
 * (`Installation.launcherOf`), and ends with `packageNotUpdated`. Then it
 * stops the Engine on the state directory the settings name, as `xrio stop`
 * does (`EngineCommands.stopOn`), and says so, ending with `xrio stop`'s
 * code where it cannot; installs the package it verified with npm, as
 * `xrio` was installed, on the Node `xrio` runs on, and where npm is
 * refused for privileges, says the commands to run; runs the new release's
 * `xrio browser install`, which installs the build it pins, with the
 * settings' flags it was given; writes again each skill file, this user's
 * or the working directory's project's, that `xrio skill install` wrote and
 * no one has changed since (`SkillCommand.writtenSkills`), by the new
 * release's `xrio skill install`; and says what it updated, from which
 * version to which. A step of the new release that fails ends it with that
 * step's code, the package updated, and names the command to run again,
 * with the settings' flags. With `--browser-only`, it runs this release's
 * `xrio browser install` alone, reading nothing from the registry.
 */
const runUpdate = Effect.fn("xrio.update")(function*(input: UpdateInput) {
  const requestId = randomUUID()
  const fail = (message: string, code: number) => failToStart(message, requestId, input.json, code)
  const refuse = (message: string) => failWith(new InvalidRequest({ message }), requestId, input.json, usageError)
  if (input.check && input.browserOnly) {
    return yield* refuse("--check and --browser-only cannot be given together: give one")
  }
  const given = yield* Installation.UpdateTools
  const { workingDirectory } = yield* Place
  const settingsWords = forwarded(yield* CommandLine)
  const own = yield* Installation.commandOf(given.packageRoot).pipe(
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
  /**
   * Runs `xrio <args>` of the release at `entry`, and ends the command where
   * it fails, `before` its words, naming `again`, the command to run once
   * it is fixed, written for `shell`.
   */
  const runOrEnd = Effect.fn("UpdateCommand.runOrEnd")(
    function*(entry: string, args: ReadonlyArray<string>, before: string, again: string, shell: Shell) {
      const code = yield* runXrio(given.node, entry, args, { json: input.json, cwd: workingDirectory })
      if (Option.isSome(code) && code.value === 0) return undefined
      // A step that refused what it was given, as a setting it cannot use, is an invalid request, as its code says.
      const end = Option.isSome(code) && code.value === usageError
        ? refuse
        : (message: string) => fail(message, code.pipe(Option.getOrElse(() => packageNotUpdated)))
      return yield* end(
        `${before}xrio ${args.slice(0, 2).join(" ")} ${
          Option.isSome(code) ? `exited with code ${code.value}, saying why above` : "could not run"
        }: ${runIn(shell)} ${again} once that is fixed`
      )
    }
  )
  if (input.browserOnly) {
    // The install's own command where an install script made it, read from its folders alone, with no npm asked.
    const script = yield* Installation.scriptOf(given.packageRoot)
    const shell = shellFor(script)
    const again = xrioCommand(shell, "browser install", settingsWords, script?.launcher)
    yield* runOrEnd(own.entry, ["browser", "install", ...settingsWords], "", again, shell)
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
  const packed = yield* NpmRegistry.download(latest).pipe(
    Effect.catch((error) => fail(error.message, packageNotUpdated))
  )
  const pins = Option.getOrNull(
    Option.map(
      yield* NpmRegistry.pinIn(packed).pipe(Effect.catch((error) => fail(error.message, packageNotUpdated))),
      (pin) => pin.version
    )
  )
  const nodeVersion = yield* NodeVersion
  const skipped = yield* Config.Boolean(skipVariable).pipe(Effect.orElseSucceed(() => false))
  // The new release's Node range, where it leaves out this Node and the check is not skipped.
  const refusingRange = Option.filter(
    Option.fromNullishOr(latest.engines?.node),
    (range) => Option.isSome(refusalOf(nodeVersion, Option.some(range))) && !skipped
  )
  if (input.check) {
    const browserWords = pins === null
      ? ""
      : `, which pins Xrio Browser ${pins}${pinned === null ? "" : ` where this one pins ${pinned}`}`
    return yield* finish(
      { latest: latest.version, updated: false, pins, skillFiles: [] },
      `xrio ${latest.version} is out, newer than this ${own.version}${browserWords}: ${
        Option.match(refusingRange, {
          onNone: () => "xrio update installs it",
          onSome: (range) =>
            `it runs on Node ${range}, which Node ${nodeVersion} is not, so xrio update installs it only on a Node in `
            + "that range"
        })
      }`
    )
  }
  const target = `${NpmRegistry.packageName}@${latest.version}`
  if (Option.isSome(refusingRange)) {
    return yield* fail(
      `xrio ${latest.version} is out, and runs on Node ${refusingRange.value}, which Node ${nodeVersion} is not: `
        + "nothing was changed. Run xrio update again on a Node in that range",
      packageNotUpdated
    )
  }
  const tools = yield* Installation.withNpm(given)
  const installation = yield* Installation.find(tools)
  const shell = shellFor(installation)
  // The steps it says where it changed nothing start with the Engine's stop on the same state directory, so that no
  // Engine of this release keeps serving it once the new one is installed.
  if (installation._tag === "Npx") {
    const npx = (command: string) => commandLine(shell, ["npx", target, ...command.split(" "), ...settingsWords])
    return yield* fail(
      `xrio ${latest.version} is out, and this xrio runs through npx, which has nothing to update: ${runIn(shell)} ${
        npx("stop")
      }, where an Engine runs; then ${npx("browser install")}; and name ${target} in later npx commands`,
      packageNotUpdated
    )
  }
  const launcher = Installation.launcherOf(installation)
  const stopCommand = xrioCommand(shell, "stop", settingsWords, launcher)
  // Run by the launcher of this install, which npm updates in place.
  const browserInstallHere = xrioCommand(shell, "browser install", settingsWords, launcher)
  if (installation._tag === "Unknown") {
    return yield* fail(
      `xrio ${latest.version} is out, and xrio cannot tell how it was installed: ${installation.why}. Nothing was `
        + `changed: ${
          runIn(shell)
        } ${stopCommand}, where an Engine runs; then update it the way it was installed, as with npm `
        + `install --global ${target} or pnpm add --global ${target}; then run ${browserInstallHere}`,
      packageNotUpdated
    )
  }
  /**
   * Where npm needs privileges this user lacks: npm's command for a user who
   * has them, and the browser's for this one, after, where `running`, the
   * Engine was not stopped, this user's stop of it.
   */
  const needsPrivileges = (why: string, running: boolean) =>
    fail(
      `npm needs privileges this user lacks to install ${target}${why}, so xrio was not updated: ${runIn(shell)}, ${
        running ? `as this user, ${stopCommand}, where an Engine runs; then, ` : ""
      }as a user who may write there, ${npmCommand(shell, installation, tools, latest.version)}; then, as this user, `
        + browserInstallHere,
      packageNotUpdated
    )
  const blocked = yield* Installation.unwritable(installation, tools)
  if (blocked !== undefined) return yield* needsPrivileges(`, as this user may not write in ${blocked}`, true)
  const { reads } = yield* readSettings(input.config, input.settings, { resolveDefault: false }).pipe(
    Effect.catch((problem) => refuse(problem.message))
  )
  const stopped = yield* EngineCommands.stopOn(valuesOf(reads).stateDirectory).pipe(
    Effect.catchTag("Ending", (error) => fail(`${error.message}. Nothing was updated`, error.code))
  )
  if (stopped._tag === "Stopped") yield* say(stopped.line)
  yield* say(`Installing ${target} with npm into ${installation.prefix}`)
  const npm = yield* installVerified(installation, tools, latest.version, packed)
  // npm names a folder it may not write in by the system's code.
  if (npm.exitCode !== 0 && /\bE(?:ACCES|PERM)\b/u.test(npm.stderr)) return yield* needsPrivileges("", false)
  if (npm.exitCode !== 0) {
    const why = npm.stderr.trim().split("\n").slice(-3).join(" ").trim()
    return yield* fail(
      `npm could not install ${target}${why === "" ? "" : `: ${why}`}. ${runIn(shell).replace("r", "R")} ${
        npmCommand(shell, installation, tools, latest.version)
      }, then ${browserInstallHere}`,
      packageNotUpdated
    )
  }
  const installed = yield* Installation.commandOf(Installation.packageIn(installation.prefix)).pipe(
    Effect.filterOrFail(
      (found) => found.version === latest.version,
      (found) => new Installation.CommandUnread({ message: `npm installed ${found.version}` })
    ),
    Effect.catch((error) => fail(`npm did not install ${target}: ${error.message}`, packageNotUpdated))
  )
  const updatedWords = `xrio was updated from ${own.version} to ${latest.version}, but `
  yield* runOrEnd(installed.entry, ["browser", "install", ...settingsWords], updatedWords, browserInstallHere, shell)
  const skillFiles = yield* SkillCommand.writtenSkills()
  for (const { project, tool } of skillFiles) {
    const args = ["skill", "install", "--tool", tool, ...(project ? ["--project"] : [])]
    yield* runOrEnd(
      installed.entry,
      args,
      updatedWords,
      xrioCommand(shell, "skill install", args.slice(2), launcher),
      shell
    )
  }
  const skillWords = skillFiles.map(({ project, tool }) => `${tool}${project ? "'s, for this project" : ""}`)
  return yield* finish(
    { latest: latest.version, updated: true, pins, skillFiles },
    `Updated xrio from ${own.version} to ${latest.version}${
      pins === null ? "" : `, and Xrio Browser to ${pins}, the build it pins`
    }${skillWords.length === 0 ? "" : `, with the skill file for ${skillWords.join(" and ")}`}`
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
      + "release pins, and write again only the skill files xrio skill install wrote that no one has changed since and "
      + "that it would write again, for this user and for the project in the working directory. It reads the npm "
      + "registry only as it runs, and never runs sudo. Where it cannot tell how xrio was installed, or npm would need "
      + "privileges this user lacks, it changes nothing and says the commands to run; where npm fails once the Engine "
      + "has stopped, it says the commands to run too"
  )
)
