// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RuleTester } from "oxlint/plugins-dev"
import { afterAll, describe, it } from "vitest"
import { declaredImports, effectFnDefaultParameterType, keptModules } from "./Plugin.ts"

RuleTester.describe = describe
RuleTester.it = it

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } })

tester.run("effect-fn-default-parameter-type", effectFnDefaultParameterType, {
  valid: [
    {
      name: "a default with a type",
      code: `Effect.fn("Probe.typed")(function*(headless: boolean = true) { return headless })`
    },
    {
      // The compiler reports this one itself, through the Effect language service.
      name: "a parameter with neither a type nor a default",
      code: `Effect.fn("Probe.bare")(function*(headless) { return headless })`
    },
    {
      name: "a destructured default with a type",
      code: `Effect.fnUntraced(function*({ port }: { port: number } = { port: 0 }) { return port })`
    },
    {
      name: "a default in a function that Effect.fn is not given",
      code: `const launch = (headless = true) => Effect.succeed(headless)`
    },
    {
      name: "a default in a function given to another Effect function",
      code: `Effect.map(Effect.succeed(1), (value = 0) => value)`
    },
    {
      name: "a function that is not Effect's",
      code: `Other.fn("Probe.other")(function*(headless = true) { return headless })`
    }
  ],
  invalid: [
    {
      name: "a named Effect.fn",
      code: `Effect.fn("Probe.named")(function*(page: Page, headless = true) { return headless })`,
      errors: [{ messageId: "untyped", data: { parameter: "headless" } }]
    },
    {
      name: "an unnamed Effect.fn",
      code: `Effect.fn(function*(count = 1) { return count })`,
      errors: [{ messageId: "untyped", data: { parameter: "count" } }]
    },
    {
      name: "an Effect.fn given pipeable functions after its body",
      code: `Effect.fn("Probe.piped")(function*(count = 1) { return count }, Effect.orDie)`,
      errors: [{ messageId: "untyped", data: { parameter: "count" } }]
    },
    {
      name: "each untyped default, beside a typed one",
      code: `Effect.fn("Probe.several")(function*(a = 1, b: number = 2, c = "") { return a + b + c })`,
      errors: [
        { messageId: "untyped", data: { parameter: "a" } },
        { messageId: "untyped", data: { parameter: "c" } }
      ]
    },
    {
      name: "a destructured default in Effect.fnUntraced",
      code: `Effect.fnUntraced(function*({ port } = { port: 0 }) { return port })`,
      errors: [{ messageId: "untyped", data: { parameter: "{ port }" } }]
    },
    {
      name: "an Effect.fn whose body is an arrow function",
      code: `Effect.fn("Probe.arrow")((count = 1) => Effect.succeed(count))`,
      errors: [{ messageId: "untyped", data: { parameter: "count" } }]
    },
    {
      name: "a default in Effect.fnUntracedEager",
      code: `Effect.fnUntracedEager(function*(after = -1) { return after })`,
      errors: [{ messageId: "untyped", data: { parameter: "after" } }]
    }
  ]
})

// Files of the fixture packages, which need not exist: one whose manifest declares one dependency in each field, and
// one that declares only the @types packages of `node`, `typed` and `@scope/typed`, which carry those packages' types
// but declare no package of those names.
const declaring = join(import.meta.dirname, "fixtures", "declaring", "src", "File.ts")
const typed = join(import.meta.dirname, "fixtures", "typed", "File.ts")
// A manifest that begins with a byte-order mark, which npm and the compiler pass over, written for the run since the
// formatter takes the mark off a committed file.
const markedFolder = mkdtempSync(join(tmpdir(), "declared-imports-"))
writeFileSync(
  join(markedFolder, "package.json"),
  `\uFEFF${JSON.stringify({ name: "@fixture/marked", dependencies: { listed: "1.0.0" } })}`
)
afterAll(() => rmSync(markedFolder, { recursive: true }))
const marked = join(markedFolder, "File.ts")
const undeclared = (name: string) => ({ messageId: "undeclared", data: { name, package: "@fixture/declaring" } })

tester.run("declared-imports", declaredImports, {
  valid: [
    { name: "a dependency", filename: declaring, code: `import { a } from "listed"` },
    {
      name: "a dependency of a manifest that begins with a byte-order mark",
      filename: marked,
      code: `import "listed"`
    },
    { name: "a scoped development dependency's subpath", filename: declaring, code: `import "@scope/listed/sub"` },
    { name: "a peer dependency's types", filename: declaring, code: `import type { A } from "peer"` },
    { name: "an optional dependency, imported dynamically", filename: declaring, code: `await import("optional")` },
    { name: "a template literal with no expressions", filename: declaring, code: "await import(`listed`)" },
    { name: "a module built into Node", filename: declaring, code: `import { join } from "node:path"` },
    { name: "the package itself, by its own name", filename: declaring, code: `import "@fixture/declaring/effect"` },
    { name: "a file of the package", filename: declaring, code: `export * from "./Other.ts"` },
    { name: "a file above the importing one", filename: declaring, code: `import "../Other.ts"` },
    {
      name: "a reference's path to a file of the package's own",
      filename: declaring,
      code: `/// <reference path="Other.d.ts" />`
    },
    {
      name: "a JSDoc comment of a TypeScript file, whose types the compiler does not take from it",
      filename: declaring,
      code: `/** Reads it as \`import("yaml")\` would. */\nexport const a = 1`
    },
    {
      name: "an attribute whose name ends as types does",
      filename: declaring,
      code: `/// <reference preserve-types="yaml" path="Other.d.ts" />`
    }
  ],
  invalid: [
    {
      name: "an undeclared package",
      filename: declaring,
      code: `import { parse } from "yaml"`,
      errors: [undeclared("yaml")]
    },
    {
      name: "an undeclared package's subpath",
      filename: declaring,
      code: `import { parse } from "yaml/util"`,
      errors: [undeclared("yaml")]
    },
    {
      name: "an undeclared package of a scope another package of it is declared in",
      filename: declaring,
      code: `import "@scope/other"`,
      errors: [undeclared("@scope/other")]
    },
    {
      name: "a package whose name only starts as a declared one does",
      filename: declaring,
      code: `import "listed-too"`,
      errors: [undeclared("listed-too")]
    },
    {
      name: "a type-only import",
      filename: declaring,
      code: `import type { Document } from "yaml"`,
      errors: [undeclared("yaml")]
    },
    {
      name: "a named re-export",
      filename: declaring,
      code: `export { parse } from "yaml"`,
      errors: [undeclared("yaml")]
    },
    {
      name: "a re-export of everything",
      filename: declaring,
      code: `export * from "yaml"`,
      errors: [undeclared("yaml")]
    },
    {
      name: "an import-equals declaration",
      filename: declaring,
      code: `import yaml = require("yaml")`,
      errors: [undeclared("yaml")]
    },
    {
      name: "an import type",
      filename: declaring,
      code: `type Document = import("yaml").Document`,
      errors: [undeclared("yaml")]
    },
    {
      name: "a dynamic import",
      filename: declaring,
      code: `await import("yaml")`,
      errors: [undeclared("yaml")]
    },
    {
      name: "a types reference",
      filename: declaring,
      code: `/// <reference types="yaml" />`,
      errors: [{ messageId: "typesReference" }]
    },
    {
      name: "a module built into Node without its scheme, which a package of that name would serve",
      filename: declaring,
      code: `import type { Stats } from "fs"`,
      errors: [{ messageId: "bareBuiltin", data: { specifier: "fs" } }]
    },
    {
      name: "a subpath of a module built into Node without its scheme",
      filename: declaring,
      code: `import { readFile } from "fs/promises"`,
      errors: [{ messageId: "bareBuiltin", data: { specifier: "fs/promises" } }]
    },
    {
      name: "a types reference to a declared package, which the compiler looks up among the @types folders first",
      filename: declaring,
      code: `/// <reference types="peer" />`,
      errors: [{ messageId: "typesReference" }]
    },
    {
      name: "a types reference to a package whose @types package is declared",
      filename: typed,
      code: `/// <reference types="node" />`,
      errors: [{ messageId: "typesReference" }]
    },
    {
      name: "a types reference by a relative path, which the compiler joins to each @types folder",
      filename: declaring,
      code: `/// <reference types="../yaml" />`,
      errors: [{ messageId: "typesReference" }]
    },
    {
      name: "a types reference with another attribute first",
      filename: declaring,
      code: `/// <reference preserve="true" types="yaml" />`,
      errors: [{ messageId: "typesReference" }]
    },
    {
      name: "a types reference in capitals",
      filename: declaring,
      code: `/// <REFERENCE TYPES="yaml" />`,
      errors: [{ messageId: "typesReference" }]
    },
    {
      name: "a package whose types alone an @types package declared carries, imported for its values",
      filename: typed,
      code: `import { a } from "typed"`,
      errors: [{ messageId: "undeclared", data: { name: "typed", package: "@fixture/typed" } }]
    },
    {
      name: "a path that leaves the package's folder",
      filename: declaring,
      code: `import "../../Elsewhere.ts"`,
      errors: [{ messageId: "outside", data: { specifier: "../../Elsewhere.ts", package: "@fixture/declaring" } }]
    },
    {
      name: "a path to an undeclared package's installed files",
      filename: declaring,
      code: `export { parse } from "../../../../node_modules/yaml/dist/index.js"`,
      errors: [{
        messageId: "outside",
        data: { specifier: "../../../../node_modules/yaml/dist/index.js", package: "@fixture/declaring" }
      }]
    },
    {
      name: "a path from the file system's root",
      filename: declaring,
      code: `import "/File.ts"`,
      errors: [{ messageId: "outside", data: { specifier: "/File.ts", package: "@fixture/declaring" } }]
    },
    {
      name: "a subpath import",
      filename: declaring,
      code: `import "#internal"`,
      errors: [{ messageId: "subpath", data: { specifier: "#internal" } }]
    },
    {
      name: "a type-only import of a package whose @types package alone is declared",
      filename: typed,
      code: `import type { A } from "@scope/typed"`,
      errors: [{ messageId: "undeclared", data: { name: "@scope/typed", package: "@fixture/typed" } }]
    },
    {
      name: "an import type of such a package",
      filename: typed,
      code: `type A = import("typed").A`,
      errors: [{ messageId: "undeclared", data: { name: "typed", package: "@fixture/typed" } }]
    },
    {
      name: "a type-only re-export of such a package",
      filename: typed,
      code: `export type { A } from "typed"`,
      errors: [{ messageId: "undeclared", data: { name: "typed", package: "@fixture/typed" } }]
    },
    {
      name: "a path into the package's own node_modules folder",
      filename: declaring,
      code: `import "../node_modules/listed/node_modules/yaml/index.js"`,
      errors: [{
        messageId: "outside",
        data: { specifier: "../node_modules/listed/node_modules/yaml/index.js", package: "@fixture/declaring" }
      }]
    },
    {
      name: "a reference's path out of the package",
      filename: declaring,
      code: `/// <reference path="../../../../node_modules/yaml/dist/index.d.ts" />`,
      errors: [{
        messageId: "outside",
        data: { specifier: "./../../../../node_modules/yaml/dist/index.d.ts", package: "@fixture/declaring" }
      }]
    },
    {
      name: "a reference's path out of the package, written with backslashes",
      filename: declaring,
      code: String.raw`/// <reference path="..\..\..\..\node_modules\yaml\dist\index.d.ts" />`,
      errors: [{
        messageId: "outside",
        data: { specifier: String.raw`./..\..\..\..\node_modules\yaml\dist\index.d.ts`, package: "@fixture/declaring" }
      }]
    },
    {
      name: "an import's path out of the package, written with backslashes",
      filename: declaring,
      code: String.raw`import "..\\..\\Elsewhere.ts"`,
      errors: [{
        messageId: "outside",
        data: { specifier: String.raw`..\..\Elsewhere.ts`, package: "@fixture/declaring" }
      }]
    },
    {
      name: "a types reference held in another attribute's value after a space",
      filename: declaring,
      code: `/// <reference data-note=" types='yaml'" path="Other.d.ts" />`,
      errors: [{ messageId: "typesReference" }]
    },
    {
      name: "a path into the package's own built output",
      filename: declaring,
      code: `import { parse } from "../dist/Leak.js"`,
      errors: [{ messageId: "outside", data: { specifier: "../dist/Leak.js", package: "@fixture/declaring" } }]
    },
    {
      name: "a declared package's subpath that climbs out of it",
      filename: declaring,
      code: `import { parse } from "listed/../../../../node_modules/yaml/dist/index.js"`,
      errors: [{
        messageId: "climbs",
        data: { specifier: "listed/../../../../node_modules/yaml/dist/index.js", name: "listed" }
      }]
    },
    {
      name: "a types reference after the directive's end",
      filename: declaring,
      code: `/// <reference /> types="yaml"`,
      errors: [{ messageId: "typesReference" }]
    },
    {
      name: "a dynamic import of a computed specifier",
      filename: declaring,
      code: `const name = "listed"\nawait import(name)`,
      errors: [{ messageId: "computed" }]
    },
    {
      name: "a dynamic import of a template literal with an expression",
      filename: declaring,
      code: "const name = \"listed\"\nawait import(`${name}`)",
      errors: [{ messageId: "computed" }]
    },
    {
      name: "a file no package.json holds",
      filename: "/File.ts",
      code: `import "listed"`,
      errors: [{ messageId: "noManifest" }]
    }
  ]
})

// A file of the fixture package as packed, in its built output, which need not exist.
const packed = join(import.meta.dirname, "fixtures", "declaring", "dist", "File.js")
const asPacked = [{ packed: true }]

tester.run("declared-imports, of a package as packed", declaredImports, {
  valid: [
    { name: "a file beside it in the built output", filename: packed, options: asPacked, code: `import "./Other.js"` },
    { name: "a dependency", filename: packed, options: asPacked, code: `import { a } from "listed"` },
    { name: "a peer dependency", filename: packed, options: asPacked, code: `import "peer"` },
    { name: "an optional dependency", filename: packed, options: asPacked, code: `await import("optional")` },
    {
      // The stated limit: a type a JavaScript file's comment names loads nothing, and a compiler reads the declarations.
      name: "a JSDoc type's import of an undeclared package in JavaScript, which loads nothing",
      filename: packed,
      options: asPacked,
      code: `/** @type {import("yaml").Document} */\nexport const a = 1`
    },
    {
      name: "a development dependency, without the option",
      filename: declaring,
      code: `import "@scope/listed"`
    }
  ],
  invalid: [
    {
      name: "a development dependency, which an install does not bring",
      filename: packed,
      options: asPacked,
      code: `import "@scope/listed/sub"`,
      errors: [{ messageId: "development", data: { name: "@scope/listed", package: "@fixture/declaring" } }]
    },
    {
      name: "a path out of the package's folder",
      filename: packed,
      options: asPacked,
      code: `import "../../Elsewhere.js"`,
      errors: [{
        messageId: "outsidePacked",
        data: { specifier: "../../Elsewhere.js", package: "@fixture/declaring" }
      }]
    },
    {
      name: "a path into a node_modules folder of the package's",
      filename: packed,
      options: asPacked,
      code: `import "../node_modules/listed/index.js"`,
      errors: [{
        messageId: "outsidePacked",
        data: { specifier: "../node_modules/listed/index.js", package: "@fixture/declaring" }
      }]
    },
    {
      name: "an undeclared package",
      filename: packed,
      options: asPacked,
      code: `import "yaml"`,
      errors: [undeclared("yaml")]
    },
    {
      name: "an import type of an undeclared package in a declaration file",
      filename: join(import.meta.dirname, "fixtures", "declaring", "dist", "File.d.ts"),
      options: asPacked,
      code: `export type Parsed = import("yaml").Document`,
      errors: [undeclared("yaml")]
    }
  ]
})

// Files of a fixture package, which need not exist: one beside the kept module, one in the folder it is kept to, and
// one below that folder.
const keeping = join(import.meta.dirname, "fixtures", "keeping")
const outside = join(keeping, "src", "File.ts")
const within = join(keeping, "src", "search", "File.ts")
const below = join(keeping, "src", "search", "pages", "File.ts")
const keptReading = [{ module: "src/search/Reading.ts", within: "src/search", reason: "it is the parsers' own." }]
const kept = (specifier: string) => ({
  messageId: "outside",
  data: { specifier, within: "src/search", reason: "it is the parsers' own." }
})

tester.run("kept-modules", keptModules, {
  valid: [
    {
      name: "an import from the folder it is kept to",
      filename: within,
      options: keptReading,
      code: `import "./Reading.ts"`
    },
    {
      name: "an import from that folder by a path through it",
      filename: within,
      options: keptReading,
      code: `import "../search/Reading.ts"`
    },
    {
      name: "an import from a folder below it",
      filename: below,
      options: keptReading,
      code: `import { textOf } from "../Reading.ts"`
    },
    {
      name: "another module of the same folder",
      filename: outside,
      options: keptReading,
      code: `import "./search/Bing.ts"`
    },
    {
      name: "a module of the same name in another folder",
      filename: outside,
      options: keptReading,
      code: `import "./other/search/Reading.ts"`
    },
    { name: "a package", filename: outside, options: keptReading, code: `import "search/Reading.ts"` },
    {
      name: "a dynamic import of a computed specifier, typed as any module whatever it names",
      filename: outside,
      options: keptReading,
      code: "const name = \"Reading\"\nawait import(`./search/${name}.ts`)"
    },
    { name: "no module kept", filename: outside, code: `import "./search/Reading.ts"` },
    {
      name: "a file no package.json holds",
      filename: "/src/File.ts",
      options: keptReading,
      code: `import "./search/Reading.ts"`
    }
  ],
  invalid: [
    {
      name: "an import from outside the folder",
      filename: outside,
      options: keptReading,
      code: `import { textOf } from "./search/Reading.ts"`,
      errors: [kept("./search/Reading.ts")]
    },
    {
      name: "a type-only import",
      filename: outside,
      options: keptReading,
      code: `import type { textOf } from "./search/Reading.ts"`,
      errors: [kept("./search/Reading.ts")]
    },
    {
      name: "an import by what it compiles to",
      filename: outside,
      options: keptReading,
      code: `import "./search/Reading.js"`,
      errors: [kept("./search/Reading.js")]
    },
    ...[".jsx", ".tsx", ".d.ts", ".mjs", ".d.mts"].map((extension) => ({
      name: `an import by its name with ${extension}`,
      filename: outside,
      options: keptReading,
      code: `import type { textOf } from "./search/Reading${extension}"`,
      errors: [kept(`./search/Reading${extension}`)]
    })),
    {
      name: "an import of a file beside it with its name and another script extension",
      filename: outside,
      options: keptReading,
      code: `import "./search/Reading.mts"`,
      errors: [kept("./search/Reading.mts")]
    },
    {
      name: "an import with no extension",
      filename: outside,
      options: keptReading,
      code: `import "./search/Reading"`,
      errors: [kept("./search/Reading")]
    },
    {
      name: "an import by a path through another folder",
      filename: join(keeping, "test", "File.test.ts"),
      options: keptReading,
      code: `import "../src/other/../search/Reading.ts"`,
      errors: [kept("../src/other/../search/Reading.ts")]
    },
    {
      name: "an import with a backslash for a separator",
      filename: outside,
      options: keptReading,
      code: String.raw`import ".\\search\\Reading.ts"`,
      errors: [kept(String.raw`.\search\Reading.ts`)]
    },
    {
      name: "a named re-export",
      filename: outside,
      options: keptReading,
      code: `export { linkOf } from "./search/Reading.ts"`,
      errors: [kept("./search/Reading.ts")]
    },
    {
      name: "a re-export of everything",
      filename: outside,
      options: keptReading,
      code: `export * from "./search/Reading.ts"`,
      errors: [kept("./search/Reading.ts")]
    },
    {
      name: "an import-equals declaration",
      filename: outside,
      options: keptReading,
      code: `import reading = require("./search/Reading.ts")`,
      errors: [kept("./search/Reading.ts")]
    },
    {
      name: "an import type",
      filename: outside,
      options: keptReading,
      code: `type TextOf = typeof import("./search/Reading.ts").textOf`,
      errors: [kept("./search/Reading.ts")]
    },
    {
      name: "a dynamic import",
      filename: outside,
      options: keptReading,
      code: `await import("./search/Reading.ts")`,
      errors: [kept("./search/Reading.ts")]
    },
    {
      name: "a dynamic import of a template literal with no expressions",
      filename: outside,
      options: keptReading,
      code: "await import(`./search/Reading.ts`)",
      errors: [kept("./search/Reading.ts")]
    },
    {
      name: "a reference's path",
      filename: outside,
      options: keptReading,
      code: `/// <reference path="search/Reading.ts" />`,
      errors: [kept("./search/Reading.ts")]
    }
  ]
})
