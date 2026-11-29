// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The repository's own lint rules, which oxlint loads as a JavaScript plugin
 * named `xrio` (see `.oxlintrc.json`).
 *
 * @module
 */
import { definePlugin, defineRule, type ESTree, type Ranged } from "@oxlint/plugins"
import { existsSync, readFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

/** The `Effect` functions that make a traced or untraced function from a body. */
const functionConstructors: ReadonlySet<string> = new Set(["fn", "fnUntraced", "fnUntracedEager"])

const isFunctionConstructor = (node: ESTree.Expression | ESTree.Super): boolean =>
  node.type === "MemberExpression" && !node.computed && node.object.type === "Identifier" &&
  node.object.name === "Effect" && functionConstructors.has(node.property.name)

/**
 * The body a call hands to `Effect.fn` or its untraced forms, written either
 * `Effect.fn(body)` or `Effect.fn("name")(body)`.
 */
const effectFunctionBody = (
  call: ESTree.CallExpression
): ESTree.Function | ESTree.ArrowFunctionExpression | undefined => {
  const { callee } = call
  const constructs = isFunctionConstructor(callee) ||
    (callee.type === "CallExpression" && isFunctionConstructor(callee.callee))
  const body = call.arguments[0]
  return constructs && (body?.type === "FunctionExpression" || body?.type === "ArrowFunctionExpression")
    ? body
    : undefined
}

/**
 * Asks for a type on every parameter with a default in an `Effect.fn` body.
 *
 * `Effect.fn` types its body as `(...args: Args) => ...` with
 * `Args extends Array<any>`, so unless an outer function type is given, as
 * when the result is assigned to a typed variable, each parameter of the body
 * is contextually typed `any`. The compiler uses a contextual parameter type
 * before a default's type, so a parameter with a default is `any` too. The
 * implicit-any checks, the compiler's own and the Effect language service's
 * for `Effect.fn` bodies, take a default as if it gave a type, so they report
 * only a parameter with neither. This rule reads syntax alone, so it also asks
 * for a type where an outer function type would have given one.
 */
export const effectFnDefaultParameterType = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require a type on each parameter with a default in an Effect.fn body, which is otherwise typed any"
    },
    messages: {
      untyped:
        "Give `{{parameter}}` a type: in an Effect.fn body, a parameter with a default and no type is typed `any`, not the default's type."
    }
  },
  create: (context) => ({
    CallExpression: (call) => {
      const body = effectFunctionBody(call)
      if (body === undefined) return
      for (const parameter of body.params) {
        if (parameter.type === "AssignmentPattern" && !parameter.left.typeAnnotation) {
          context.report({
            node: parameter,
            messageId: "untyped",
            data: { parameter: context.sourceCode.getText(parameter.left) }
          })
        }
      }
    }
  })
})

/** The fields of a manifest that name what its package may import: the license boundary's test reads the same. */
export const dependencyFields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const

/** A package as its manifest describes it: its folder, its name and what it may import. */
interface Manifest {
  readonly directory: string
  readonly name: string | undefined
  readonly declared: ReadonlySet<string>
}

/** The names a manifest's dependency field lists, or none when it is absent or not an object. */
const namesIn = (manifest: object, field: (typeof dependencyFields)[number]): ReadonlyArray<string> => {
  const names: unknown = field in manifest ? Reflect.get(manifest, field) : undefined
  return typeof names === "object" && names !== null ? Object.keys(names) : []
}

/**
 * The manifest of the package that holds `file`: the nearest `package.json`
 * above it, read anew for each file, so that a long-running linter, as an
 * editor's, sees a dependency as soon as it is declared. A manifest that is
 * not a JSON object is one that declares nothing.
 */
const manifestOf = (file: string): Manifest | undefined => {
  for (let directory = dirname(file);; directory = dirname(directory)) {
    const path = join(directory, "package.json")
    if (existsSync(path)) {
      // A byte-order mark is taken off, as the license boundary's test does.
      const read: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, ""))
      const manifest = typeof read === "object" && read !== null ? read : {}
      const name: unknown = "name" in manifest ? manifest.name : undefined
      return {
        directory,
        name: typeof name === "string" ? name : undefined,
        declared: new Set(dependencyFields.flatMap((field) => namesIn(manifest, field)))
      }
    }
    if (dirname(directory) === directory) return undefined
  }
}

/** The package a bare specifier names: its first segment, or its first two for a scoped package. */
const packageOf = (specifier: string): string =>
  specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/")

/** Whether `specifier` names a file by its path, relative to the importing file or from the file system's root. */
const isPath = (specifier: string): boolean =>
  specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../") ||
  isAbsolute(specifier)

/**
 * The folders at a package's root that hold its built output, which the
 * linter skips: a file there is no source of the package's own. The license
 * boundary's test skips the same folders.
 */
export const builtOutputFolders: ReadonlyArray<string> = ["dist", ".tsbuild"]

/**
 * Whether the file at `target` is one of the package's own: inside its
 * folder, not inside a `node_modules` folder there, whose files are its
 * dependencies' and their dependencies', declared or not, and not in its
 * built output, which the linter does not read.
 */
export const isOwnFile = (target: string, directory: string): boolean => {
  const inside = relative(directory, target)
  const segments = inside.split(sep)
  return !inside.startsWith("..") && !isAbsolute(inside) && !segments.includes("node_modules") &&
    !builtOutputFolders.includes(segments[0] ?? "")
}

/**
 * How an import of `specifier` from `file`, in the package `manifest`
 * describes, stands: `declared` when it names a file of the package's own, a
 * module built into the runtime by its `node:` name, the package itself by
 * its own name, or a package its manifest names; otherwise why not.
 */
const standing = (
  file: string,
  specifier: string,
  manifest: Manifest
): "bareBuiltin" | "climbs" | "declared" | "outside" | "subpath" | "undeclared" => {
  // A backslash is a separator to the compiler, as `lint/Compiler.test.ts`'s case "reads a backslash in an import's
  // path as a separator" shows.
  const written = specifier.replaceAll("\\", "/")
  if (isPath(written)) {
    return isOwnFile(resolve(dirname(file), written), manifest.directory) ? "declared" : "outside"
  }
  if (specifier.startsWith("#")) return "subpath"
  // The compiler follows `..` out of the package's folder, in a subpath of a package with no `exports`, as the case
  // "follows .. out of the package's folder, in a subpath of a package with no exports" shows.
  if (written.split("/").some((segment) => segment === "." || segment === "..")) return "climbs"
  // The compiler loads a package named as a built-in for a bare name, as the case "loads a package named fs for a bare
  // import of fs" shows.
  if (isBuiltin(specifier)) return specifier.startsWith("node:") ? "declared" : "bareBuiltin"
  const name = packageOf(specifier)
  return name === manifest.name || manifest.declared.has(name) ? "declared" : "undeclared"
}

/** The text of a string literal, or of a template literal with no expressions; undefined for any other expression. */
const writtenText = (node: ESTree.Expression): string | undefined => {
  if (node.type === "Literal" && typeof node.value === "string") return node.value
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? undefined
  return undefined
}

/**
 * The values a triple-slash `reference` directive gives its `types` or `path`
 * attribute (`name`): once a comment starts as the directive, every value of
 * that name anywhere in the comment, after the directive's end included,
 * whose name comes after a space or at the start, in any case, so that no
 * value the comment holds goes unread.
 */
const referenced = (comment: string, name: "path" | "types"): ReadonlyArray<string> => {
  if (!/^\/\s*<reference\b/iu.test(comment)) return []
  return [...comment.matchAll(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "giu"))].map((
    [, double, single]
  ) => double ?? single ?? "")
}

/**
 * Refuses an import of a package the importing file's own package does not
 * declare. The compiler resolves a bare specifier through a `node_modules`
 * folder above the importing file, as `lint/Compiler.test.ts`'s case
 * "resolves a bare specifier through a node_modules folder above the
 * importing file" shows, so a package installed for the workspace's root
 * resolves from every package below it, declared or not. A package that
 * declares every import is one whose imports a check of its manifest sees
 * whole: of its dependencies' licenses, for one.
 *
 * Every form that imports by a written specifier is read: a static import or
 * re-export, `import x = require()`, an `import()` type, a dynamic `import()`,
 * whose specifier must then be written out, since one computed as the
 * program runs can name any package, and a `/// <reference>` directive's
 * `path`. A directive's `types` is refused whatever it names: the compiler
 * looks it up in an `@types` folder above the project before the package of
 * that name, so it can load types the package does not declare, as the case
 * "looks a types reference up in an @types folder above the project before
 * the package of that name" shows. A module built into Node counts only by
 * its `node:` name: the compiler loads a package of that name for a bare
 * name, as the case "loads a package named fs for a bare import of fs"
 * shows. No JSDoc or JSX pragma is read: the MIT packages' source is `.ts`
 * files, as the license boundary's test holds it to, and in a `.ts` file the
 * compiler takes no types from JSDoc and looks no JSX runtime up for a
 * pragma, as the cases "takes no types from JSDoc in a .ts file" and "looks
 * no JSX runtime up for a JSX pragma in a .ts file" show. A path must name a
 * file of the package's own: in its folder, in no `node_modules` folder there
 * and not in its built output; and a package's subpath must hold no `.` or
 * `..` segment, since the compiler follows `..` out of the package's folder,
 * in a subpath of a package with no `exports`, as the case "follows .. out of
 * the package's folder, in a subpath of a package with no exports" shows. A
 * subpath import (`#name`) is refused, since the manifest's `imports` field
 * can map it to any package.
 */
export const declaredImports = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Require every package a file imports to be declared in its own package's package.json" },
    messages: {
      undeclared:
        "{{package}}'s package.json does not declare `{{name}}`: declare it, so that a check of what the package depends on sees it.",
      climbs:
        "`{{specifier}}` has a `.` or `..` segment, which can lead out of `{{name}}` to any file: import a file the package exports.",
      outside:
        "`{{specifier}}` names a file that is not {{package}}'s own source, being outside its folder, in a node_modules folder or in its built output: import it by the name of a package declared.",
      bareBuiltin:
        "`{{specifier}}` names a module built into Node without `node:`, so the compiler would load a package of that name installed for the workspace with it: write `node:{{specifier}}`.",
      subpath:
        "`{{specifier}}` is a subpath import, which the package's `imports` field can map to any package: import the file by its relative path.",
      typesReference:
        "A `/// <reference types>` directive's name is looked up in each `@types` folder above the project, the workspace root's included, before the package of that name is, so it can load types the package does not declare: import the types from a declared package.",
      computed:
        "Write this import's specifier out: one computed as the program runs can name any package, declared or not.",
      noManifest: "No package.json holds this file, so its imports cannot be held to what a package declares."
    }
  },
  create: (context) => {
    const file = context.physicalFilename
    const manifest = manifestOf(file)
    const check = (node: Ranged, specifier: string) => {
      if (manifest === undefined) return
      const stands = standing(file, specifier, manifest)
      if (stands === "declared") return
      context.report({
        node,
        messageId: stands,
        data: { specifier, name: packageOf(specifier), package: manifest.name ?? "This file's package" }
      })
    }
    return {
      Program: (program) => {
        if (manifest === undefined) {
          context.report({ node: program, messageId: "noManifest" })
          return
        }
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type !== "Line") continue
          if (referenced(comment.value, "types").length > 0) {
            context.report({ node: comment, messageId: "typesReference" })
          }
          // The compiler reads a reference's path relative to the file, with no `./`, as the case "reads a reference's
          // path relative to the file, with no ./" shows.
          for (const path of referenced(comment.value, "path")) {
            check(comment, isAbsolute(path.replaceAll("\\", "/")) ? path : `./${path}`)
          }
        }
      },
      ImportDeclaration: (node) => check(node.source, node.source.value),
      ExportNamedDeclaration: (node) => {
        if (node.source) check(node.source, node.source.value)
      },
      ExportAllDeclaration: (node) => check(node.source, node.source.value),
      TSExternalModuleReference: (node) => check(node.expression, node.expression.value),
      TSImportType: (node) => check(node.source, node.source.value),
      ImportExpression: (node) => {
        const specifier = writtenText(node.source)
        if (specifier === undefined) context.report({ node: node.source, messageId: "computed" })
        else check(node.source, specifier)
      }
    }
  }
})

/** The `xrio` oxlint plugin. */
export default definePlugin({
  meta: { name: "xrio" },
  rules: {
    "declared-imports": declaredImports,
    "effect-fn-default-parameter-type": effectFnDefaultParameterType
  }
})
