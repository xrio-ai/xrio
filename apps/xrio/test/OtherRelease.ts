// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `xrio` as `KeepEngineOutput.ts` runs it, but of the release the variable
 * `OTHER_RELEASE` names, where it is set: `xrio --version` gives it, and an
 * Engine of this process says it in `GET /v1/engine`, so that a test can run
 * an Engine of another release than the command it then runs. A module hook
 * gives the package file `Version.ts` reads with that `version`, so nothing
 * of `xrio`'s own changes. An Engine a command of it starts runs this script
 * too, given the variable as every variable but those `Finder` never passes
 * on (`neverPassed`).
 */
import { registerHooks } from "node:module"

const release = process.env["OTHER_RELEASE"]
const packageFile = new URL("../package.json", import.meta.url).href
if (release !== undefined) {
  registerHooks({
    load: (url, context, nextLoad) => {
      const loaded = nextLoad(url, context)
      if (url !== packageFile || loaded.source === undefined) return loaded
      const text = typeof loaded.source === "string" ? loaded.source : new TextDecoder().decode(loaded.source)
      const read: object = JSON.parse(text)
      return { ...loaded, source: JSON.stringify({ ...read, version: release }) }
    }
  })
}

await import("./KeepEngineOutput.ts")
