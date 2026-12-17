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
import { Effect, FileSystem, Schema } from "effect"
import { fileURLToPath } from "node:url"
import { rolldown } from "rolldown"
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
 * second away, since the lazy object gives `default` itself. The bundle
 * fails (`SnapshotBundleFailed`) where any `require` of one of Node's
 * modules by its `node:` name, that is not in `eagerNodeModules`, is left
 * anywhere in it, whatever it is bound to, or where a binding the rewrite
 * made lazy is still wrapped, as a bundler that writes one otherwise would
 * leave it, or where none is found at all.
 */
export const lazyRequires = (code: string): Effect.Effect<string, SnapshotBundleFailed> => {
  const names: Array<string> = []
  const rewritten = code.replace(
    /^let (node_[A-Za-z0-9_$]+) = require\("(node:[a-z0-9_/]+)"\);$/gm,
    (line, name: string, id: string) => {
      if (eagerNodeModules.has(id)) return line
      names.push(name)
      return `let ${name} = __xrioLazyRequire(${JSON.stringify(id)});`
    }
  )
  if (names.length === 0) {
    return Effect.fail(new SnapshotBundleFailed({ reason: "the bundle requires none of Node's modules as expected" }))
  }
  let unwrapped = rewritten
  for (const name of names) unwrapped = unwrapped.split(`${name} = __toESM(${name}, 1);`).join("")
  const left = [
    ...[...unwrapped.matchAll(/\brequire(?:\$\d+)?\s*\(\s*(["'`])(node:[a-z0-9_/]+)\1\s*\)/g)]
      .filter((match) => !eagerNodeModules.has(match[2] ?? ""))
      .map((match) => match[0]),
    ...names.filter((name) =>
      new RegExp(`__toESM\\(\\s*${name.replaceAll("$", "\\$")}(?![A-Za-z0-9_$])`).test(unwrapped)
    )
      .map((name) => `__toESM(${name})`)
  ]
  if (left.length > 0) {
    return Effect.fail(
      new SnapshotBundleFailed({
        reason: `the bundle requires Node's modules in a form not rewritten: ${left.join(", ")}`
      })
    )
  }
  const first = unwrapped.search(/^let node_/m)
  return Effect.succeed(`${unwrapped.slice(0, first)}${lazyRequire}${unwrapped.slice(first)}`)
}

const failed = (error: unknown) =>
  new SnapshotBundleFailed({ reason: error instanceof Error ? error.message : String(error) })

/**
 * Writes the bundle to `file`, whose folder must be the package's `dist/` or
 * one laid out as it is, its requires rewritten (`lazyRequires`), and gives
 * the modules it holds. Not minified, as the command's bundle is not.
 */
export const bundleSnapshot = Effect.fn("SnapshotBundle.bundle")(function*(packageFolder: string, file: string) {
  const fileSystem = yield* FileSystem.FileSystem
  const chunk = yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () =>
        rolldown({
          cwd: packageFolder,
          input: snapshotEntry,
          platform: "node",
          plugins: [bundledModulesInPlace],
          // Effect reads `import.meta.env` where a bundler for the browser gives one; Node gives none, and the
          // CommonJS bundle none either.
          transform: { define: { "import.meta.env": "undefined" } }
        }),
      catch: failed
    }),
    (built) =>
      Effect.tryPromise({
        try: () => built.generate({ format: "cjs", codeSplitting: false, sourcemap: false, minify: false }),
        catch: failed
      }),
    (built) => Effect.promise(() => built.close())
  )
  const [only, ...others] = chunk.output
  if (only === undefined || only.type !== "chunk" || others.length > 0) {
    return yield* new SnapshotBundleFailed({ reason: "the bundler wrote other than one file" })
  }
  yield* fileSystem.writeFileString(file, yield* lazyRequires(only.code)).pipe(Effect.mapError(failed))
  return only.moduleIds
})
