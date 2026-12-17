// SPDX-License-Identifier: AGPL-3.0-only
/**
 * How the running `xrio-ai` package was installed, as `xrio update` tells
 * it before it changes anything, and the npm command that updates it: by
 * xrio.com's install script, into a folder of its own (`~/.xrio` by
 * default), whose npm prefix is that folder's `npm` and whose command, its
 * `bin/xrio`, runs the package on the Node the script chose; or by
 * `npm install --global`, into npm's global prefix. Any other install, by
 * pnpm, npx or a checkout of the source, is one `xrio update` cannot tell,
 * and it updates nothing there.
 */
import { SystemErrors } from "@xrio-ai/engine"
import { Context, Effect, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { constants, existsSync, realpathSync } from "node:fs"
import { access, readFile, realpath } from "node:fs/promises"
import { basename, delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { packageName } from "./NpmRegistry.ts"

/**
 * Where the running package is, and the Node and npm that update it: by
 * default, the package's own root, found from this module's file as
 * `../package.json` is found; the Node this process runs on; and the npm
 * that came with it, its `npm-cli.js`, run on that Node. Tests set each to
 * stand-ins of their own, so that none reaches the real registry.
 */
export interface Tools {
  readonly packageRoot: string
  readonly node: string
  readonly npm: string
}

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
export const npmFor = (node: string, platform: NodeJS.Platform, searchPath: string | undefined): string => {
  const beside = npmBeside(node, platform)
  if (platform === "win32" || existsSync(beside)) return beside
  for (const folder of (searchPath ?? "").split(delimiter)) {
    if (folder === "") continue
    try {
      const found = realpathSync(join(folder, "npm"))
      if (found.endsWith(".js")) return found
    } catch {
      // Not in this folder.
    }
  }
  return beside
}

/** The tools `xrio update` runs with ({@link Tools}). */
export const UpdateTools = Context.Reference<Tools>("xrio/xrio/UpdateTools", {
  defaultValue: () => ({
    packageRoot: fileURLToPath(new URL("..", import.meta.url)),
    node: process.execPath,
    npm: npmFor(process.execPath, process.platform, process.env["PATH"])
  })
})

/**
 * How the package was installed: by the install script, into `folder`,
 * with its npm prefix `prefix`; by npm's global install, into `prefix`; or
 * in a way `xrio update` cannot tell, and why.
 */
export type Installation =
  | { readonly _tag: "Script"; readonly folder: string; readonly prefix: string }
  | { readonly _tag: "Global"; readonly prefix: string }
  | { readonly _tag: "Unknown"; readonly why: string }

/** The folder below an npm prefix that holds its packages: `lib/node_modules`, or `node_modules` on Windows. */
const packagesBelow = (platform: NodeJS.Platform) => platform === "win32" ? ["node_modules"] : ["lib", "node_modules"]

/** The folder below an npm prefix that holds its commands: `bin`, or the prefix itself on Windows. */
const commandsBelow = (platform: NodeJS.Platform) => platform === "win32" ? [] : ["bin"]

/** The root of the package `xrio-ai` installed in the npm prefix `prefix`. */
export const packageIn = (prefix: string, platform: NodeJS.Platform = process.platform) =>
  join(prefix, ...packagesBelow(platform), packageName)

/** `path` as the system resolves it, its links followed, or none where it cannot be resolved. */
const resolved = (path: string) => Effect.promise(() => realpath(path).catch(() => undefined))

/** Whether there is anything at `path`. */
const exists = (path: string) => Effect.promise(() => access(path).then(() => true, () => false))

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
 * `npm` folder of a folder whose `bin/xrio` is there is the install
 * script's; one that is the global prefix the npm of `tools` gives is
 * npm's global install; any other is unknown, as one npm cannot be asked of.
 */
export const find = Effect.fn("Installation.find")(function*(
  tools: Tools,
  platform: NodeJS.Platform = process.platform
) {
  const root = yield* resolved(tools.packageRoot)
  // The prefix whose packages folder would hold the package, which does where its path is that folder's `xrio-ai`.
  const prefix = root === undefined ? undefined : dirnameTimes(root, packagesBelow(platform).length + 1)
  if (root === undefined || prefix === undefined || packageIn(prefix, platform) !== root) {
    return {
      _tag: "Unknown",
      why: "it does not run from an npm prefix's packages, as an install by pnpm, by npx or from a checkout runs"
    } satisfies Installation
  }
  const folder = dirname(prefix)
  if (basename(prefix) === "npm" && (yield* exists(join(folder, "bin", "xrio")))) {
    return { _tag: "Script", folder, prefix } satisfies Installation
  }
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

/** `path`'s folder `times` folders up. */
const dirnameTimes = (path: string, times: number) => {
  let folder = path
  for (let step = 0; step < times; step++) folder = dirname(folder)
  return folder
}

/**
 * The npm arguments that install `what`, a version of the package as npm
 * names it, `xrio-ai@<version>`, or the path of its package, for
 * `installation`, as its install was made.
 */
export const installArguments = (
  installation: Exclude<Installation, { readonly _tag: "Unknown" }>,
  what: string
): ReadonlyArray<string> => [
  "install",
  "--global",
  ...(installation._tag === "Script" ? ["--prefix", installation.prefix] : []),
  "--no-fund",
  "--no-audit",
  "--no-update-notifier",
  "--loglevel=error",
  what
]

/** The system's codes for a folder this user may not write in. */
const refusals: ReadonlySet<string> = new Set(["EACCES", "EPERM", "EROFS"])

/** Whether this user may not write in `folder`, where it is there: one that is not there refuses nothing. */
const refusesWrites = (folder: string) =>
  Effect.promise(() =>
    access(folder, constants.W_OK).then(
      () => false,
      (error: unknown) => refusals.has(SystemErrors.codeOf(error) ?? "")
    )
  )

/**
 * The first folder npm writes in to install the package for
 * `installation` that this user may not write in, where they are there, or
 * none: the prefix's packages and commands folders, and npm's cache, as the
 * npm of `tools` gives it (`npm config get cache`), with the folders npm
 * writes below it; so that an install that would need privileges this user
 * lacks changes nothing, the Engine's stop among it, as a cache made by an
 * npm run as root once would make it. A cache npm cannot be asked of is not
 * checked.
 */
export const unwritable = Effect.fn("Installation.unwritable")(function*(
  installation: Exclude<Installation, { readonly _tag: "Unknown" }>,
  tools: Tools,
  platform: NodeJS.Platform = process.platform
) {
  const cache = (yield* npmOutput(tools, ["config", "get", "cache"])).stdout?.trim()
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
