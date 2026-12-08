// SPDX-License-Identifier: AGPL-3.0-only
import { Context, Option, Schema } from "effect"
import { createRequire } from "node:module"

/** The package's own version, which releases set, as `xrio --version` and the MCP server give it. */
export const version: string = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.String }))(
  createRequire(import.meta.url)("../package.json")
).pipe(Option.match({ onNone: () => "unknown", onSome: (found) => found.version }))

/** The version of the package whose browser defaults the CLI resolves. */
export const PackageVersion = Context.Reference<string>("xrio/xrio/PackageVersion", { defaultValue: () => version })
