// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Generates TypeScript types for the Chrome DevTools Protocol from the
 * protocol definition of the Chromium version Xrio Browser is built from;
 * `scripts/generate-protocol.ts` runs it.
 *
 * Inputs, in `protocol/`: `browser_protocol.json` and `js_protocol.json`
 * (produced from Chromium's `.pdl` files by `browser/tools/export-protocol.sh`)
 * and `xrio_protocol.json` (our own `Xrio` domain). Output:
 * `src/generated/protocol.ts`, which is committed and never edited by hand.
 */
import { Console, Effect, FileSystem, Path, Schema } from "effect"
import { Buffer } from "node:buffer"

// The protocol definition, validated so that the generator below can rely on
// its shape.

const Documentation = {
  description: Schema.optionalKey(Schema.String),
  experimental: Schema.optionalKey(Schema.Boolean),
  deprecated: Schema.optionalKey(Schema.Boolean)
}

interface Shape {
  readonly description?: string
  readonly experimental?: boolean
  readonly deprecated?: boolean
  readonly type?: "string" | "integer" | "number" | "boolean" | "any" | "array" | "object"
  readonly $ref?: string
  readonly enum?: ReadonlyArray<string>
  readonly items?: Shape
  readonly properties?: ReadonlyArray<Property>
}

interface Property extends Shape {
  readonly name: string
  readonly optional?: boolean
}

const shapeFields = {
  ...Documentation,
  type: Schema.optionalKey(Schema.Literals(["string", "integer", "number", "boolean", "any", "array", "object"])),
  $ref: Schema.optionalKey(Schema.String),
  enum: Schema.optionalKey(Schema.Array(Schema.String)),
  items: Schema.optionalKey(Schema.suspend((): Schema.Codec<Shape> => ShapeSchema)),
  properties: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<Property> => PropertySchema)))
}

const isWellFormed = Schema.makeFilter((shape: Shape) => {
  if (shape.type === undefined && shape.$ref === undefined) return "Expected a type or a $ref"
  if (shape.type === "array" && shape.items === undefined) return "Expected the items of an array"
  return undefined
})

const ShapeSchema: Schema.Codec<Shape> = Schema.Struct(shapeFields).check(isWellFormed)

const PropertySchema: Schema.Codec<Property> = Schema.Struct({
  ...shapeFields,
  name: Schema.String,
  optional: Schema.optionalKey(Schema.Boolean)
}).check(isWellFormed)

const TypeDefinition = Schema.Struct({ ...shapeFields, id: Schema.String }).check(isWellFormed)

const CommandDefinition = Schema.Struct({
  ...Documentation,
  name: Schema.String,
  parameters: Schema.optionalKey(Schema.Array(PropertySchema)),
  returns: Schema.optionalKey(Schema.Array(PropertySchema))
})

const DomainDefinition = Schema.Struct({
  ...Documentation,
  domain: Schema.String,
  types: Schema.optionalKey(Schema.Array(TypeDefinition)),
  commands: Schema.optionalKey(Schema.Array(CommandDefinition)),
  events: Schema.optionalKey(Schema.Array(CommandDefinition))
})
type DomainDefinition = typeof DomainDefinition.Type

const decodeProtocol = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ domains: Schema.Array(DomainDefinition) }))
)

// Code generation.

const capitalize = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1)

const docComment = (
  item: { readonly description?: string; readonly experimental?: boolean; readonly deprecated?: boolean },
  indent: string
): string => {
  const lines = (item.description ?? "").split("\n").filter((line) => line.trim() !== "")
  if (item.experimental === true) lines.push("@experimental")
  if (item.deprecated === true) lines.push("@deprecated")
  if (lines.length === 0) return ""
  const body = lines.map((line) => `${indent} * ${line.replaceAll("*/", "*\\/")}`).join("\n")
  return `${indent}/**\n${body}\n${indent} */\n`
}

const typeExpression = (shape: Shape, indent: string): string => {
  if (shape.$ref !== undefined) return shape.$ref
  if (shape.enum !== undefined) return shape.enum.map((value) => JSON.stringify(value)).join(" | ")
  switch (shape.type) {
    case "string":
      return "string"
    case "integer":
    case "number":
      return "number"
    case "boolean":
      return "boolean"
    case "array":
      // `isWellFormed` guarantees the items; "unknown" only satisfies the types.
      return `ReadonlyArray<${shape.items === undefined ? "unknown" : typeExpression(shape.items, indent)}>`
    case "object":
      return shape.properties === undefined || shape.properties.length === 0
        ? "Readonly<Record<string, unknown>>"
        : objectLiteral(shape.properties, indent)
    case "any":
    default:
      // Besides "any", only a missing type, which `isWellFormed` rules out.
      return "unknown"
  }
}

const objectLiteral = (properties: ReadonlyArray<Property>, indent: string): string => {
  const inner = indent + "  "
  const members = properties.map((property) =>
    docComment(property, inner)
    + `${inner}readonly ${property.name}${property.optional === true ? "?" : ""}: ${typeExpression(property, inner)}`
  )
  return `{\n${members.join("\n")}\n${indent}}`
}

const declaration = (name: string, properties: ReadonlyArray<Property> | undefined): string =>
  properties === undefined || properties.length === 0
    ? `    export type ${name} = Readonly<Record<string, never>>`
    : `    export interface ${name} ${objectLiteral(properties, "    ")}`

const generateDomain = (domain: DomainDefinition): string => {
  const parts: Array<string> = []
  for (const type of domain.types ?? []) {
    parts.push(
      docComment(type, "    ")
        + (type.type === "object" && type.properties !== undefined && type.properties.length > 0
          ? `    export interface ${type.id} ${objectLiteral(type.properties, "    ")}`
          : `    export type ${type.id} = ${typeExpression(type, "    ")}`)
    )
  }
  for (const command of domain.commands ?? []) {
    const name = capitalize(command.name)
    parts.push(docComment(command, "    ") + declaration(`${name}Params`, command.parameters))
    parts.push(declaration(`${name}Result`, command.returns))
  }
  for (const event of domain.events ?? []) {
    parts.push(docComment(event, "    ") + declaration(`${capitalize(event.name)}Event`, event.parameters))
  }
  return docComment(domain, "")
    + `export declare namespace ${domain.domain} {\n${parts.join("\n\n")}\n}`
}

const generate = (domains: ReadonlyArray<DomainDefinition>): string => {
  const commandEntries = domains.flatMap((domain) =>
    (domain.commands ?? []).map((command) =>
      `  readonly "${domain.domain}.${command.name}": {\n`
      + `    readonly params: ${domain.domain}.${capitalize(command.name)}Params\n`
      + `    readonly result: ${domain.domain}.${capitalize(command.name)}Result\n`
      + "  }"
    )
  )
  const eventEntries = domains.flatMap((domain) =>
    (domain.events ?? []).map((event) =>
      `  readonly "${domain.domain}.${event.name}": ${domain.domain}.${capitalize(event.name)}Event`
    )
  )
  // The file keeps the definitions' descriptions: the Xrio domain's are Xrio's, and every other
  // domain's are Chromium's and V8's, so it states both licenses.
  return [
    "// SPDX-License-Identifier: AGPL-3.0-only AND BSD-3-Clause",
    "// Copyright The Chromium Authors",
    "// Generated by scripts/generate-protocol.ts from protocol/*.json. The Xrio domain's",
    "// definitions are Xrio's, under AGPL-3.0-only; every other domain's are converted from",
    "// Chromium's and V8's, whose descriptions it keeps, under BSD-3-Clause. Do not edit.",
    "",
    ...domains.map(generateDomain).flatMap((code) => [code, ""]),
    "/** Every command, by method name, with its parameters and result. */",
    `export interface Commands {\n${commandEntries.join("\n")}\n}`,
    "",
    "/** Every event, by method name, with its parameters. */",
    `export interface Events {\n${eventEntries.join("\n")}\n}`,
    ""
  ].join("\n")
}

// Sorted by code point rather than by locale, so that every machine generates
// the same file.
const byName = (a: DomainDefinition, b: DomainDefinition): number =>
  a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0

/** The committed protocol types differ from what the generator writes from their definitions. */
export class GeneratedProtocolMismatch
  extends Schema.TaggedError<GeneratedProtocolMismatch>()("GeneratedProtocolMismatch", { path: Schema.String })
{
  override get message(): string {
    return `${this.path} differs from what its definitions generate: run pnpm --filter @xrio-dev/driver generate:protocol`
  }
}

/**
 * Writes `src/generated/protocol.ts` under `packageDirectory` from the definitions in its `protocol/`;
 * given `--check`, writes nothing and fails when the file differs from what it would write, so that a
 * hand edit of the file, its license lines included, fails CI.
 */
export const runProtocolGeneration = Effect.fn("ProtocolGeneration.run")(function*(
  argumentsValues: ReadonlyArray<string>,
  packageDirectory: string
) {
  const check = (yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Literal("--check")).check(Schema.isMaxLength(1))
  )(argumentsValues)).length === 1
  const fileSystem = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const output = path.join(packageDirectory, "src", "generated", "protocol.ts")

  const protocols = yield* Effect.forEach(
    ["browser_protocol.json", "js_protocol.json", "xrio_protocol.json"],
    (file) =>
      fileSystem.readFileString(path.join(packageDirectory, "protocol", file)).pipe(Effect.flatMap(decodeProtocol))
  )
  const domains = protocols.flatMap((protocol) => protocol.domains).toSorted(byName)
  const content = generate(domains)
  if (check) {
    // Compared as bytes: reading the file as text would drop a byte order mark the generator never writes.
    if (!Buffer.from(yield* fileSystem.readFile(output)).equals(Buffer.from(content, "utf8"))) {
      return yield* new GeneratedProtocolMismatch({ path: output })
    }
    return yield* Console.log(`${output} matches its definitions`)
  }
  yield* fileSystem.writeFileString(output, content)
  const commands = domains.reduce((total, domain) => total + (domain.commands?.length ?? 0), 0)
  const events = domains.reduce((total, domain) => total + (domain.events?.length ?? 0), 0)
  return yield* Console.log(`Wrote ${output}: ${domains.length} domains, ${commands} commands, ${events} events`)
})
