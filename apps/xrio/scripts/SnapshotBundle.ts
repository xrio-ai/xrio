// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The bundle a startup snapshot is built from: `src/SnapshotEntry.ts` and
 * every module it reaches, dynamic imports included, as one CommonJS file,
 * `dist/snapshot.cjs`, which Node's snapshot builder takes (it runs one
 * script, and loads nothing but Node's own modules). The package's build
 * writes it beside the command; `StartupSnapshot` builds the snapshot from
 * it on the user's machine, where its paths, which its modules make from
 * their own file's place, are the package's.
 *
 * A snapshot cannot hold what Node keeps outside JavaScript: Node's HTTP
 * parser, a SQLite database's binding, a socket's. So each of Node's own
 * modules the bundle requires, but `lazyNodeModules`'s exceptions, is
 * required as it is first used, not as the bundle loads (`lazyRequires`).
 *
 * @module
 */
import { Effect, Schema } from "effect"
import { fileURLToPath } from "node:url"
import { type Plugin, rolldown } from "rolldown"
import { bundleFileName } from "../src/StartupSnapshot.ts"
import { bundledModulesInPlace } from "./BundledInPlace.ts"

/** The bundler failed, or its output is not the bundle this build makes. */
class SnapshotBundleFailed extends Schema.TaggedError<SnapshotBundleFailed>()("SnapshotBundleFailed", {
  reason: Schema.String
}) {}

/** The bundle's name in the package's `dist/`, where the command finds it. */
export const snapshotBundleName = bundleFileName

/** The entry the bundle starts from. */
const snapshotEntry = fileURLToPath(new URL("../src/SnapshotEntry.ts", import.meta.url))

/**
 * Node's modules the bundle requires as it loads: those it needs there, none
 * of which holds anything a snapshot cannot. Every other is required as it is
 * first used.
 */
const eagerNodeModules: ReadonlySet<string> = new Set(["node:module", "node:path", "node:url", "node:v8"])

/**
 * What the bundle requires a module of Node's through, in place of
 * `require`: an object that requires it as a property of it is first read,
 * and gives every property as the module does, `default` as the module
 * itself, as the bundler's own wrapping of a CommonJS module gives it.
 */
const lazyRequire = `const __xrioLazyRequire = (id) => {
  let loaded;
  const load = () => (loaded ??= require(id));
  return new Proxy({}, {
    get: (_, key) => (key === "default" ? load() : key === "__esModule" ? undefined : load()[key]),
    has: (_, key) => key in load(),
    ownKeys: () => Reflect.ownKeys(load()),
    getOwnPropertyDescriptor: (_, key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(load(), key);
      return descriptor === undefined ? undefined : { ...descriptor, configurable: true };
    }
  });
};
`

/**
 * The bundler requires each of Node's modules once, at the top of the
 * bundle, as `let node_fs = require("node:fs");`, and wraps one imported
 * whole as `node_fs = __toESM(node_fs, 1);`, which copies its properties,
 * and so would require it: both lines of each module not in
 * `eagerNodeModules` are rewritten, the first to `__xrioLazyRequire`, the
 * second away, since the lazy object gives `default` itself. A bundle where
 * neither is found as written fails the build, so that a bundler that writes
 * them otherwise is noticed.
 */
const lazyRequires = (code: string): string => {
  const names: Array<string> = []
  const rewritten = code.replace(
    /^let (node_[A-Za-z0-9_$]+) = require\("(node:[a-z0-9_/]+)"\);$/gm,
    (line, name: string, id: string) => {
      if (eagerNodeModules.has(id)) return line
      names.push(name)
      return `let ${name} = __xrioLazyRequire(${JSON.stringify(id)});`
    }
  )
  if (names.length === 0) throw new Error("the bundle requires none of Node's modules as this build expects")
  let unwrapped = rewritten
  for (const name of names) unwrapped = unwrapped.split(`${name} = __toESM(${name}, 1);`).join("")
  const first = unwrapped.search(/^let node_/m)
  return `${unwrapped.slice(0, first)}${lazyRequire}${unwrapped.slice(first)}`
}

const lazyRequiresPlugin: Plugin = {
  name: "xrio-lazy-node-modules",
  renderChunk: (code) => lazyRequires(code)
}

const failed = (error: unknown) =>
  new SnapshotBundleFailed({ reason: error instanceof Error ? error.message : String(error) })

/**
 * Writes the bundle to `file`, whose folder must be the package's `dist/` or
 * one laid out as it is, and gives the modules it holds. Not minified, as
 * the command's bundle is not.
 */
export const bundleSnapshot = Effect.fn("SnapshotBundle.bundle")(function*(packageFolder: string, file: string) {
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () =>
        rolldown({
          cwd: packageFolder,
          input: snapshotEntry,
          platform: "node",
          plugins: [bundledModulesInPlace, lazyRequiresPlugin],
          // Effect reads `import.meta.env` where a bundler for the browser gives one; Node gives none, and the
          // CommonJS bundle none either.
          transform: { define: { "import.meta.env": "undefined" } }
        }),
      catch: failed
    }),
    (built) =>
      Effect.tryPromise({
        try: () =>
          built.write({
            file,
            format: "cjs",
            codeSplitting: false,
            sourcemap: false,
            minify: false
          }),
        catch: failed
      }).pipe(
        Effect.map((written) => written.output.flatMap((chunk) => chunk.type === "chunk" ? chunk.moduleIds : []))
      ),
    (built) => Effect.promise(() => built.close())
  )
})
