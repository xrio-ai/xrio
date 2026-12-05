// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem } from "effect"
import { basename, dirname, join } from "node:path"
import { output } from "./Command.ts"

/**
 * How macOS names a build's processes: the name of each executable in its
 * application bundle, the browser's and its helpers', Crashpad's handler
 * among them, and the bundle's identifier, which begins each of its
 * helpers' identifiers.
 */
export interface MacBrowser {
  readonly executables: ReadonlySet<string>
  readonly bundleIdentifier: string
}

/**
 * The longest process name the kernel keeps for a process, which a capture
 * gives: a longer executable's name reaches it cut to this many characters.
 */
const kernelNameLength = 16

/**
 * Whether `seen`, a process name as the system gives it, is the name of one
 * of `executables`: the same, or, as the kernel's own record of a process
 * has it, an executable's name cut to `kernelNameLength` characters.
 */
export const isNamed = (seen: string, executables: ReadonlySet<string>) =>
  executables.has(seen) ||
  (seen.length === kernelNameLength && [...executables].some((executable) => executable.startsWith(seen)))

/** The names of the executable files directly in `directory`, or none if it does not exist. */
const executablesIn = Effect.fn("MacBrowser.executablesIn")(function*(directory: string) {
  const fileSystem = yield* FileSystem.FileSystem
  if (!(yield* fileSystem.exists(directory))) return []
  const names: Array<string> = []
  for (const name of yield* fileSystem.readDirectory(directory)) {
    const info = yield* fileSystem.stat(join(directory, name))
    if (info.type === "File" && (info.mode & 0o100) !== 0) names.push(name)
  }
  return names
})

/**
 * The application bundle that `executablePath`, its browser's executable in
 * `<bundle>.app/Contents/MacOS/`, belongs to, as `MacBrowser` describes it.
 * The helpers are in its framework's `Helpers` folder, of each version it
 * holds: executables, and helper applications, whose executables are in
 * their own `Contents/MacOS/`.
 */
export const macBrowser = Effect.fn("MacBrowser.macBrowser")(function*(executablePath: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const contents = dirname(dirname(executablePath))
  const executables = new Set([basename(executablePath)])
  const frameworks = join(contents, "Frameworks")
  for (const framework of (yield* fileSystem.readDirectory(frameworks)).filter((name) => name.endsWith(".framework"))) {
    const versions = join(frameworks, framework, "Versions")
    if (!(yield* fileSystem.exists(versions))) continue
    for (const version of yield* fileSystem.readDirectory(versions)) {
      const helpers = join(versions, version, "Helpers")
      for (const name of yield* executablesIn(helpers)) executables.add(name)
      if (!(yield* fileSystem.exists(helpers))) continue
      for (const helper of (yield* fileSystem.readDirectory(helpers)).filter((name) => name.endsWith(".app"))) {
        for (const name of yield* executablesIn(join(helpers, helper, "Contents", "MacOS"))) executables.add(name)
      }
    }
  }
  const bundleIdentifier = (yield* output("plutil", [
    "-extract",
    "CFBundleIdentifier",
    "raw",
    join(contents, "Info.plist")
  ])).trim()
  return { executables, bundleIdentifier } satisfies MacBrowser
})
