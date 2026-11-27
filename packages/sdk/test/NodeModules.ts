// SPDX-License-Identifier: MIT
/**
 * A process that loads both of the SDK's entries, makes a client of each with
 * the options its argument gives, as JSON, asks the Engine at the options'
 * `url` for its health through each, and prints, as JSON, each of Node's
 * built-in modules that anything it loaded for that imported, the SDK, the
 * contract, Effect or any other dependency, by the file that imported it: so
 * that a test can show what a client loads of Node's. A hook of Node's own
 * module loader sees every import, a dynamic one included, as it is
 * resolved; only this file's own imports are left out.
 *
 * @module
 */
// oxlint-disable-next-line no-restricted-imports -- its hook records what the SDK loads, and loads nothing itself.
import { registerHooks } from "node:module"
import { fileURLToPath } from "node:url"

const imported: Array<{ readonly module: string; readonly by: string }> = []
registerHooks({
  resolve: (specifier, context, next) => {
    const resolved = next(specifier, context)
    const by = context.parentURL ?? ""
    if (resolved.url.startsWith("node:") && by !== import.meta.url) {
      imported.push({ module: resolved.url, by: by.startsWith("file:") ? fileURLToPath(by) : by })
    }
    return resolved
  }
})

const options = JSON.parse(process.argv[2] ?? "{}")
const { createClient } = await import("@xrio/sdk")
const { XrioClient } = await import("@xrio/sdk/effect")
const { Effect } = await import("effect")
const { FetchHttpClient } = await import("effect/http")
await (await createClient(options)).health()
await Effect.runPromise(
  Effect.flatMap(XrioClient.make(options), (client) => client.health).pipe(Effect.provide(FetchHttpClient.layer))
)
process.stdout.write(JSON.stringify(imported))
