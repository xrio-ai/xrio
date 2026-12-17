// SPDX-License-Identifier: AGPL-3.0-only
// For SnapshotEntry.test.ts: a command's start as `main.ts` makes it, for the package in the folder given, with the
// command line given after it: `StartupSnapshot.start` with this process, its builds started from the builder's
// source. Where it returns, the command would run as before, and this writes `as before`.
//
// usage: node SnapshotLaunchProcess.ts <package folder> <argument>...
import { spawn } from "node:child_process"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { start, thisProcess } from "../src/StartupSnapshot.ts"

const [packageFolder = "", ...args] = process.argv.slice(2)
const builder = fileURLToPath(new URL("../src/SnapshotBuild.ts", import.meta.url))
start({
  ...thisProcess(),
  packageFolder,
  argv: [process.execPath, join(packageFolder, "dist", "main.js"), ...args],
  startBuild: ([, ...buildArgs], log) => {
    spawn(process.execPath, [builder, ...buildArgs], { detached: true, stdio: ["ignore", log, log] }).unref()
  }
})
process.stdout.write("as before\n")
