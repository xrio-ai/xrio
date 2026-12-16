// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `xrio` as `StartedEngines.placesWithEngine` runs it: `../src/main.ts`, after
 * one thing more in the Engine `xrio` starts in the background, which writes
 * to no output. `xrio` starts that Engine with its own script, this one, and
 * `serve` as the command right after it, its log file's flags following, so
 * there what the process writes to its
 * standard output and error is also appended to `<pid>.log` in the folder
 * `KEEP_ENGINE_OUTPUT` names, for a test to say why an Engine exited before
 * it was found. The variable reaches the Engine, as every variable but
 * `NODE_OPTIONS` and the few `Finder` never passes on (`neverPassed`) does.
 */
import { appendFileSync } from "node:fs"
import { join } from "node:path"

const folder = process.env["KEEP_ENGINE_OUTPUT"]
if (folder !== undefined && process.argv[2] === "serve") {
  const file = join(folder, `${process.pid}.log`)
  for (const stream of [process.stdout, process.stderr]) {
    // Bound here, so that the method wrapped is never called without its stream, whatever the call's receiver.
    stream.write = new Proxy(stream.write.bind(stream), {
      apply: (write, _self, args: Parameters<typeof stream.write>) => {
        try {
          appendFileSync(file, args[0])
        } catch {
          // What cannot be kept is still written where it was going.
        }
        return Reflect.apply(write, undefined, args)
      }
    })
  }
}

await import("../src/main.ts")
