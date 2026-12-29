// SPDX-License-Identifier: AGPL-3.0-only
/**
 * How the running `xrio-ai` package was installed, as `xrio update` tells
 * it before it changes anything, and the npm command that updates it: by
 * an install script, into a folder of its own (`~/.xrio` by default for
 * xrio.com's `install.sh`), whose npm prefix is that folder's `npm` and
 * whose command in its `bin` runs the package on the Node the script
 * chose; or by `npm install --global`, into npm's global prefix. Any other
 * install, by pnpm, npx or a checkout of the source, is one `xrio update`
 * cannot tell, and it updates nothing there.
 */
import { SystemErrors } from "@xrio-ai/engine"
import { Context, Effect, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { constants } from "node:fs"
import { access, readFile, realpath } from "node:fs/promises"
import { basename, delimiter, dirname, join, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { packageName } from "./NpmRegistry.ts"

/**
 * Where the running package is, and the Node and npm that update it: by
 * default, the package's own root, found from this module's file as
 * `../package.json` is found; the Node this process runs on; and the npm
 * that came with it, its `npm-cli.js`, run on that Node, found as `xrio
 * update` needs it (`withNpm`). Tests set each to stand-ins of their own,
 * so that none reaches the real registry.
 */
export interface Tools {
  readonly packageRoot: string
  readonly node: string
  readonly npm: string
}

/** The tools as `xrio update` is given them: its npm, where none is given, found as it needs it (`withNpm`). */
type GivenTools = Omit<Tools, "npm"> & { readonly npm: string | undefined }

/** The `npm-cli.js` of the npm that came with the Node at `node`, as Node's own archives place it. */
const npmBeside = (node: string, platform: NodeJS.Platform) =>
  platform === "win32"
    ? join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js")
    : join(dirname(dirname(node)), "lib", "node_modules", "npm", "bin", "npm-cli.js")

/**
 * The `npm-cli.js` that updates `xrio` run on `node`: the one that came with
 * that Node, where it is there; or else the one the `npm` the folders of
 * `searchPath` find first leads to, its links followed, as a system's own
 * package of npm installs it apart from Node's, as Debian's and Ubuntu's
 * do; or else the first, so that a missing npm is said as such. On Windows,
 * where `npm` is a script, only the first is looked for.
 */
export const npmFor = Effect.fn("Installation.npmFor")(function*(
  node: string,
  platform: NodeJS.Platform,
  searchPath: string | undefined
) {
  const beside = npmBeside(node, platform)
  if (platform === "win32" || (yield* exists(beside))) return beside
  for (const folder of (searchPath ?? "").split(delimiter)) {
    if (folder === "") continue
    const found = yield* resolved(join(folder, "npm"))
    if (found?.endsWith(".js") === true) return found
  }
  return beside
})

/** The tools `xrio update` is given ({@link Tools}): no npm by default, which `withNpm` finds as it is needed. */
export const UpdateTools = Context.Reference<GivenTools>("xrio/xrio/UpdateTools", {
  defaultValue: () => ({
    packageRoot: fileURLToPath(new URL("..", import.meta.url)),
    node: process.execPath,
    npm: undefined
  })
})

/** `given`, with the npm it names, or else the one `npmFor` finds for its Node on this system's `PATH`. */
export const withNpm = Effect.fn("Installation.withNpm")(function*(given: GivenTools) {
  const npm = given.npm ?? (yield* npmFor(given.node, process.platform, process.env["PATH"]))
  return { ...given, npm } satisfies Tools
})

/**
 * How the package was installed: by an install script, whose command is
 * `launcher`, with its npm prefix `prefix`; by npm's global install, into `prefix`; or
 * run by npx, from its cache, which a later npx command names the version
 * of; or in a way `xrio update` cannot tell, and why.
 */
type Installation =
  | { readonly _tag: "Script"; readonly launcher: string; readonly prefix: string }
  | { readonly _tag: "Global"; readonly prefix: string }
  | { readonly _tag: "Npx" }
  | { readonly _tag: "Unknown"; readonly why: string }

/** An install `xrio update` updates with npm: the install script's, or npm's global one. */
export type Updatable = Extract<Installation, { readonly _tag: "Script" | "Global" }>

/** The folder below an npm prefix that holds its packages: `lib/node_modules`, or `node_modules` on Windows. */
const packagesBelow = (platform: NodeJS.Platform) => platform === "win32" ? ["node_modules"] : ["lib", "node_modules"]

/** The folder below an npm prefix that holds its commands: `bin`, or the prefix itself on Windows. */
const commandsBelow = (platform: NodeJS.Platform) => platform === "win32" ? [] : ["bin"]

/**
 * The names of the command an install script puts in its folder's `bin`,
 * the first one found naming the install's: on Windows, the launcher
 * `xrio.exe`, or a `xrio.cmd`; elsewhere `install.sh`'s `xrio`, a shell
 * script, which Windows cannot run by itself.
 */
const scriptCommands = (platform: NodeJS.Platform) => platform === "win32" ? ["xrio.exe", "xrio.cmd"] : ["xrio"]

/** The root of the package `xrio-ai` installed in the npm prefix `prefix`. */
export const packageIn = (prefix: string, platform: NodeJS.Platform = process.platform) =>
  join(prefix, ...packagesBelow(platform), packageName)

/** `path` as the system resolves it, its links followed, or none where it cannot be resolved. */
const resolved = Effect.fn("Installation.resolved")(function*(path: string) {
  return yield* Effect.promise(() => realpath(path).catch(() => undefined))
})

/** Whether there is anything at `path`. */
const exists = Effect.fn("Installation.exists")(function*(path: string) {
  return yield* Effect.promise(() => access(path).then(() => true, () => false))
})

/**
 * What the npm of `tools` gives for `args`, run on its Node: its standard
 * output once it has ended 0, or none, with its standard error.
 */
export const npmOutput = Effect.fn("Installation.npmOutput")(function*(tools: Tools, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Effect.scoped(Effect.gen(function*() {
    const handle = yield* spawner.spawn(ChildProcess.make(tools.node, [tools.npm, ...args], { stdin: "ignore" }))
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
        handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
        handle.exitCode
      ],
      { concurrency: 3 }
    )
    return { stdout: exitCode === 0 ? stdout : undefined, stderr, exitCode }
  })).pipe(Effect.catch((error) => Effect.succeed({ stdout: undefined, stderr: error.message, exitCode: undefined })))
})

/**
 * How the package at `tools.packageRoot` was installed ({@link Installation}),
 * as its resolved path tells: in the packages folder of an npm prefix, as
 * npm's global install places it, or else unknown. A prefix that is the
 * `npm` folder of a folder whose `bin` holds an install script's command
 * (`scriptCommands`) is that script's; one that is the global prefix the npm of `tools` gives is
 * npm's global install; any other is unknown, as one npm cannot be asked of.
 */
export const find = Effect.fn("Installation.find")(function*(
  tools: Tools,
  platform: NodeJS.Platform = process.platform
) {
  const root = yield* resolved(tools.packageRoot)
  // npx's cache, `_npx` below npm's cache, which npx installs each version it runs in.
  if (root !== undefined && root.split(sep).includes("_npx")) return { _tag: "Npx" } satisfies Installation
  // The prefix whose packages folder would hold the package, which does where its path is that folder's `xrio-ai`.
  const prefix = root === undefined ? undefined : dirnameTimes(root, packagesBelow(platform).length + 1)
  if (root === undefined || prefix === undefined || packageIn(prefix, platform) !== root) {
    return {
      _tag: "Unknown",
      why: "it does not run from an npm prefix's packages, as an install by pnpm, by npx or from a checkout runs"
    } satisfies Installation
  }
  const script = yield* scriptIn(prefix, platform)
  if (script !== undefined) return script
  const asked = yield* npmOutput(tools, ["prefix", "--global"])
  const global = asked.stdout === undefined ? undefined : yield* resolved(asked.stdout.trim())
  return global === prefix
    ? { _tag: "Global", prefix } satisfies Installation
    : {
      _tag: "Unknown",
      why: asked.stdout === undefined
        ? "npm could not be asked for its global prefix, to tell whether it installed it"
        : "it runs from an npm prefix that is not npm's global one"
    } satisfies Installation
})

/**
 * The install script's install whose npm prefix is `prefix`, where it is
 * one: a prefix named `npm` whose folder's `bin` holds a script's command
 * (`scriptCommands`), the first found; otherwise none.
 */
const scriptIn = Effect.fn("Installation.scriptIn")(function*(prefix: string, platform: NodeJS.Platform) {
  if (basename(prefix) !== "npm") return undefined
  for (const name of scriptCommands(platform)) {
    const launcher = join(dirname(prefix), "bin", name)
    if (yield* exists(launcher)) return { _tag: "Script", launcher, prefix } satisfies Installation
  }
  return undefined
})

/**
 * The install script's install the package at `packageRoot` runs from,
 * its links followed, as `find` tells it, but read from the folders alone,
 * with no npm asked: for a command that needs only the install's own
 * command, as `xrio update --browser-only` does; otherwise none.
 */
export const scriptOf = Effect.fn("Installation.scriptOf")(function*(
  packageRoot: string,
  platform: NodeJS.Platform = process.platform
) {
  const root = yield* resolved(packageRoot)
  if (root === undefined) return undefined
  const prefix = dirnameTimes(root, packagesBelow(platform).length + 1)
  return packageIn(prefix, platform) === root ? yield* scriptIn(prefix, platform) : undefined
})

/** `path`'s folder `times` folders up. */
const dirnameTimes = (path: string, times: number) => {
  let folder = path
  for (let step = 0; step < times; step++) folder = dirname(folder)
  return folder
}

/**
 * The npm arguments that install `what`, a version of the package as npm
 * names it, `xrio-ai@<version>`, or the path of its package, for
 * `installation`, into the prefix it was found in, which a user whose npm
 * reads another global prefix installs into all the same.
 */
export const installArguments = (
  installation: Updatable,
  what: string
): ReadonlyArray<string> => [
  "install",
  "--global",
  "--prefix",
  installation.prefix,
  "--no-fund",
  "--no-audit",
  "--no-update-notifier",
  "--loglevel=error",
  what
]

/**
 * The command that runs the `xrio` of `installation`, as a person types it,
 * by its path, so that another `xrio` the shell finds first, as one of
 * another install, is not run in its place: the install script's command
 * found in its `bin`; for npm's global install, the command npm puts in its
 * prefix's commands folder, `bin/xrio`, or `xrio.cmd` in the prefix on
 * Windows; otherwise `xrio`, as the shell finds it, for an install `xrio
 * update` cannot tell.
 */
export const launcherOf = (installation: Installation, platform: NodeJS.Platform = process.platform) =>
  installation._tag === "Script"
    ? installation.launcher
    : installation._tag === "Global"
    ? join(installation.prefix, ...commandsBelow(platform), platform === "win32" ? "xrio.cmd" : "xrio")
    : "xrio"

/** The system's codes for a folder this user may not write in. */
const refusals: ReadonlySet<string> = new Set(["EACCES", "EPERM", "EROFS"])

/**
 * Whether this user may not write in `folder`, or, where it is not there,
 * in the nearest folder above it that is, where npm would make it: as a
 * cache npm has not made yet in a folder this user may not write in.
 */
const refusesWrites = Effect.fn("Installation.refusesWrites")(function*(folder: string) {
  for (let at = folder;; at = dirname(at)) {
    const code = yield* Effect.promise(() =>
      access(at, constants.W_OK).then(() => undefined, (error: unknown) => SystemErrors.codeOf(error))
    )
    if (code !== "ENOENT" || dirname(at) === at) return code !== undefined && refusals.has(code)
  }
})

/**
 * The first folder npm writes in to install the package for
 * `installation` that this user may not write in, where they are there, or
 * none: the prefix's packages and commands folders, and npm's cache, as the
 * npm of `tools` gives it for a global install (`npm config get cache
 * --global` with the prefix), with the folders npm writes
 * below it, each where it is there or the nearest folder above it that is; so that an install that would need privileges this user
 * lacks changes nothing, the Engine's stop among it, as a cache made by an
 * npm run as root once would make it. A cache npm cannot be asked of is not
 * checked.
 */
export const unwritable = Effect.fn("Installation.unwritable")(function*(
  installation: Updatable,
  tools: Tools,
  platform: NodeJS.Platform = process.platform
) {
  // As the install reads its settings: npm's global ones, with no project's `.npmrc`, and the prefix it is given.
  const cache = (yield* npmOutput(tools, ["config", "get", "cache", "--global", "--prefix", installation.prefix]))
    .stdout?.trim()
  const folders = [
    join(installation.prefix, ...packagesBelow(platform)),
    join(installation.prefix, ...commandsBelow(platform)),
    ...(cache === undefined || cache === ""
      ? []
      : [cache, ...["", "content-v2", "index-v5", "tmp"].map((below) => join(cache, "_cacache", below))])
  ]
  for (const folder of folders) {
    if (yield* refusesWrites(folder)) return folder
  }
  return undefined
})

/** The package's `package.json`, as `xrio update` reads it: its version and its command's file. */
const PackageFile = Schema.Struct({
  version: Schema.String,
  bin: Schema.Struct({ xrio: Schema.String })
})

/** The package's version and the file its `xrio` command runs, as the `package.json` at `root` gives them. */
export const commandOf = Effect.fn("Installation.commandOf")(function*(root: string) {
  const text = yield* Effect.tryPromise({
    try: () => readFile(join(root, "package.json"), "utf8"),
    catch: () => new CommandUnread({ message: `${join(root, "package.json")} cannot be read` })
  })
  const file = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PackageFile))(text).pipe(
    Effect.mapError(() => new CommandUnread({ message: `${join(root, "package.json")} names no xrio command` }))
  )
  return { version: file.version, entry: join(root, file.bin.xrio) }
})

/** The package's `package.json` cannot be read, or names no `xrio` command, and why. */
export class CommandUnread extends Schema.TaggedError<CommandUnread>()("CommandUnread", { message: Schema.String }) {}
