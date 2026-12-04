// SPDX-License-Identifier: AGPL-3.0-only
import { Console, Effect, Path, Schema } from "effect"
import { createHash } from "node:crypto"
import { generatePersonaJsonSchema, Persona, UnsupportedPersonaSchema } from "xrio-contract"
import { decodeGeneratorMode, writeOrCheckGeneratedFiles } from "./GeneratedFiles.ts"
import { type NativePattern, nativePattern } from "./NativePattern.ts"

/** Generated AGPL native transport types and codecs, without resource admission. */
interface NativePersonaArtifacts {
  readonly header: string
  readonly source: string
  readonly schemaIdentity: string
}

type Scalar = "string" | "number" | "boolean" | "null"
interface Checks {
  readonly integer: boolean
  readonly minimum?: number
  readonly maximum?: number
  readonly patterns: ReadonlyArray<NativePattern>
  readonly relations: ReadonlyArray<
    { readonly left: string; readonly operator: "atMost" | "equal"; readonly right: string }
  >
  readonly minItems?: number
  readonly maxItems?: number
  readonly uniqueItems: boolean
}
interface Property {
  readonly name: string
  readonly member: string
  readonly optional: boolean
  readonly node: NativeNode
}
type Shape =
  | { readonly kind: Scalar; readonly literal?: string | number | boolean }
  | { readonly kind: "object"; readonly properties: ReadonlyArray<Property> }
  | { readonly kind: "union"; readonly branches: ReadonlyArray<NativeNode>; readonly exclusive: boolean }
  | { readonly kind: "array"; readonly item: NativeNode }
interface NativeNode {
  readonly index: number
  readonly type: string
  readonly shape: Shape
  readonly checks: Checks
  readonly height: number
}
const fail = (path: string, construct: string) => Effect.fail(new UnsupportedPersonaSchema({ path, construct }))
const record = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const stringArray = Schema.Array(Schema.String)
const listLength = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4096 }))
const relations = Schema.Array(
  Schema.Struct({ left: Schema.String, operator: Schema.Literals(["atMost", "equal"]), right: Schema.String })
)
const cppKeywords = new Set(
  "alignas alignof and and_eq asm auto bitand bitor bool break case catch char char8_t char16_t char32_t class compl concept const consteval constexpr constinit const_cast continue decltype default delete do double dynamic_cast else enum explicit export extern false float for friend goto if inline int long mutable namespace new noexcept not not_eq nullptr operator or or_eq private protected public register reinterpret_cast requires return short signed sizeof static static_assert static_cast struct switch template this thread_local throw true try typedef typeid typename union unsigned using virtual void volatile wchar_t while xor xor_eq co_await co_return co_yield"
    .split(" ")
)
const memberName = (name: string) =>
  name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z])([A-Z][a-z])/g, "$1_$2").toLowerCase()
const cppString = (value: string) =>
  "\"" + value.split("").map((character) => {
    if (character === "\"" || character === "\\") return `\\${character}`
    const code = character.charCodeAt(0)
    return code < 32 || code === 127 ? `\\${code.toString(8).padStart(3, "0")}` : character
  }).join("") + "\""
const cppNumber = (value: number) => {
  const text = String(value)
  return /[.e]/.test(text) ? text : `${text}.0`
}
const scalarType: Readonly<Record<Scalar, string>> = {
  string: "std::string",
  number: "double",
  boolean: "bool",
  null: "std::monostate"
}
// A struct is named after its place in the schema, such as PersonaHardware
// for the Persona's hardware, unless its schema declares a type name of its
// own. Code that uses the generated types then reads like the schema.
const nativeTypeName = /^Persona[A-Z][A-Za-z0-9]{0,62}$/
const pascalCase = (name: string) => name.charAt(0).toUpperCase() + name.slice(1)
const sourceType = (node: NativeNode) => node.type
const decodeName = (node: NativeNode) => `Decode${node.index}`
const encodeName = (node: NativeNode) => `Encode${node.index}`
const encoderChildren = (node: NativeNode): ReadonlyArray<NativeNode> => {
  if (node.shape.kind === "object") return node.shape.properties.map((property) => property.node)
  if (node.shape.kind === "array") return [node.shape.item]
  if (node.shape.kind !== "union") return []
  return node.shape.branches.filter((branch, index, all) =>
    all.findIndex((candidate) => candidate.type === branch.type) === index
  )
}

const compile = Effect.fn("PersonaNativeGeneration.compile")(function*(document: Readonly<Record<string, unknown>>) {
  const nodes: Array<NativeNode> = []
  const definitions = record(document["$defs"]) ? document["$defs"] : {}
  const referenceNodes = new Map<string, NativeNode>()
  const active = new Set<string>()
  let nextIndex = 0
  const checksFor = Effect.fn("PersonaNativeGeneration.checks")(
    function*(input: Readonly<Record<string, unknown>>, path: string) {
      let integer = false
      let minimum: number | undefined
      let minItems: number | undefined
      let maxItems: number | undefined
      let uniqueItems = false
      let maximum: number | undefined
      const patterns: Array<NativePattern> = []
      const comparisons: Array<typeof relations.Type[number]> = []
      const visit: (value: unknown, location: string) => Effect.Effect<void, UnsupportedPersonaSchema> = Effect.fn(
        "PersonaNativeGeneration.visitChecks"
      )(function*(value, location) {
        if (!record(value)) return yield* fail(location, "invalid generated check")
        for (const [key, payload] of Object.entries(value)) {
          switch (key) {
            case "allOf":
              if (!Array.isArray(payload)) return yield* fail(location, "invalid generated conjunction")
              for (const [index, child] of payload.entries()) yield* visit(child, `${location}/${index}`)
              break
            case "type":
              if (payload !== "integer") return yield* fail(location, "unsupported generated check type")
              integer = true
              break
            case "minimum":
            case "maximum": {
              const bound = yield* Schema.decodeUnknownEffect(Schema.Finite)(payload).pipe(
                Effect.mapError(() =>
                  new UnsupportedPersonaSchema({ path: location, construct: "nonfinite native bound" })
                )
              )
              if (key === "minimum") {
                minimum = Math.max(minimum ?? bound, bound)
              } else maximum = Math.min(maximum ?? bound, bound)
              break
            }
            case "pattern":
              if (typeof payload !== "string") {
                return yield* fail(location, "invalid native pattern")
              }
              patterns.push(yield* nativePattern(payload, location))
              break
            case "minItems":
            case "maxItems": {
              const count = yield* Schema.decodeUnknownEffect(listLength)(payload).pipe(
                Effect.mapError(() => new UnsupportedPersonaSchema({ path: location, construct: "invalid list bound" }))
              )
              if (key === "minItems") minItems = Math.max(minItems ?? count, count)
              else maxItems = Math.min(maxItems ?? count, count)
              break
            }
            case "uniqueItems":
              if (payload !== true) return yield* fail(location, "invalid list uniqueness")
              uniqueItems = true
              break
            case "xrioPropertyRelations":
              comparisons.push(
                ...yield* Schema.decodeUnknownEffect(relations, { onExcessProperty: "error" })(payload).pipe(
                  Effect.mapError(() =>
                    new UnsupportedPersonaSchema({ path: location, construct: "invalid native property relation" })
                  )
                )
              )
              break
            default:
              return yield* fail(location, `unsupported generated check: ${key}`)
          }
        }
        return yield* Effect.void
      })
      if (input["allOf"] !== undefined) yield* visit({ allOf: input["allOf"] }, `${path}/checks`)
      return {
        integer,
        ...(minimum === undefined ? {} : { minimum }),
        ...(minItems === undefined ? {} : { minItems }),
        ...(maxItems === undefined ? {} : { maxItems }),
        uniqueItems,
        ...(maximum === undefined ? {} : { maximum }),
        patterns,
        relations: comparisons
      } satisfies Checks
    }
  )
  // Every name the header declares, with what it declares, so that no name
  // is declared twice for different things. Persona is the root's alone.
  const symbols = new Map<string, string>([
    ["PersonaValidationError", "the decoding error"],
    ["PersonaSchemaIdentity", "the identity function"]
  ])
  const claim = (typeName: string, meaning: string, path: string) => {
    const previous = symbols.get(typeName)
    if (previous !== undefined && previous !== meaning) {
      return fail(path, `native type name ${typeName} would name two different types; declare a type name for each`)
    }
    symbols.set(typeName, meaning)
    return Effect.void
  }
  const node: (
    input: unknown,
    path: string,
    depth: number,
    typeName: string,
    declared: boolean
  ) => Effect.Effect<NativeNode, UnsupportedPersonaSchema> = Effect.fn("PersonaNativeGeneration.node")(
    function*(input, path, depth, typeName, declared) {
      if (!record(input)) return yield* fail(path, "invalid generated node")
      if (depth > 64 || nextIndex >= 1024) return yield* fail(path, "native definition exceeds 64 levels or 1024 nodes")
      const reference = input["$ref"]
      if (reference !== undefined) {
        if (typeof reference !== "string" || !reference.startsWith("#/$defs/")) {
          return yield* fail(path, "unsupported native reference")
        }
        const name = yield* Effect.try({
          try: () => decodeURIComponent(reference.slice(8)).replaceAll("~1", "/").replaceAll("~0", "~"),
          catch: () => new UnsupportedPersonaSchema({ path, construct: "invalid native reference encoding" })
        })
        const previous = referenceNodes.get(name)
        if (previous !== undefined) {
          if (depth + previous.height + 1 > 64) return yield* fail(path, "native definition exceeds 64 levels")
          return { ...previous, height: previous.height + 1 }
        }
        if (active.has(name) || !Object.hasOwn(definitions, name)) {
          return yield* fail(path, "recursive or missing native reference")
        }
        const isTypeName = nativeTypeName.test(name)
        active.add(name)
        const resolved = yield* node(
          definitions[name],
          `$/$defs/${name}`,
          depth + 1,
          isTypeName ? name : typeName,
          isTypeName
        )
        active.delete(name)
        referenceNodes.set(name, resolved)
        return { ...resolved, height: resolved.height + 1 }
      }
      const index = nextIndex++
      const checks = yield* checksFor(input, path)
      let shape: Shape
      let type: string
      const literal = input["const"]
      if (Object.hasOwn(input, "const")) {
        if (typeof literal !== "string" && typeof literal !== "number" && typeof literal !== "boolean") {
          return yield* fail(path, "unsupported native literal")
        }
        if (
          typeof literal === "string" &&
          (literal.length > 4096 || literal.split("").some((character) => character.charCodeAt(0) > 127))
        ) {
          return yield* fail(path, "native literal requires bounded ASCII")
        }
        if (typeof literal === "number" && !Number.isFinite(literal)) {
          return yield* fail(path, "nonfinite native literal")
        }
        const kind = typeof literal
        if (kind !== "string" && kind !== "number" && kind !== "boolean") {
          return yield* fail(path, "unsupported native literal kind")
        }
        shape = { kind, literal }
        type = scalarType[kind]
      } else if (input["anyOf"] !== undefined || input["oneOf"] !== undefined) {
        const alternatives = input["anyOf"] ?? input["oneOf"]
        if (!Array.isArray(alternatives) || alternatives.length === 0) return yield* fail(path, "empty native union")
        // Object branches take the union's name. When they hold the same fields,
        // they become one struct, and the union validates each branch's values
        // without a variant. Only a declared union of different types gets a
        // name of its own; other variants are written out where they are used.
        const branches = yield* Effect.forEach(
          alternatives,
          (branch, branchIndex) => node(branch, `${path}/anyOf/${branchIndex}`, depth + 1, typeName, declared)
        )
        const types = [...new Set(branches.map((branch) => branch.type))]
        if (types.length === 1) type = types[0] ?? "std::monostate"
        else if (!declared) type = `std::variant<${types.join(", ")}>`
        else if (types.includes(typeName)) {
          return yield* fail(
            path,
            "a declared union that mixes its struct with other branches needs a name for the struct"
          )
        } else {
          yield* claim(typeName, `variant ${types.join(",")}`, path)
          type = typeName
        }
        shape = { kind: "union", branches, exclusive: input["oneOf"] !== undefined }
      } else if (input["type"] === "array") {
        // A list holds items of one type and is bounded, so decoding is too.
        if (checks.maxItems === undefined) return yield* fail(path, "native list requires a maximum length")
        if ((checks.minItems ?? 0) > checks.maxItems) return yield* fail(path, "reversed native list bounds")
        const item = yield* node(input["items"], `${path}/items`, depth + 1, `${typeName}Item`, false)
        if (checks.uniqueItems && !["std::string", "double", "bool"].includes(item.type)) {
          return yield* fail(path, "native list uniqueness requires plain items")
        }
        shape = { kind: "array", item }
        type = `std::vector<${item.type}>`
      } else if (input["type"] === "object") {
        const fields = input["properties"]
        if (!record(fields) || input["additionalProperties"] !== false) {
          return yield* fail(path, "native object must be closed")
        }
        const required = yield* Schema.decodeUnknownEffect(stringArray)(input["required"]).pipe(
          Effect.mapError(() => new UnsupportedPersonaSchema({ path, construct: "invalid native required properties" }))
        )
        const properties: Array<Property> = []
        const members = new Set<string>()
        for (const [name, field] of Object.entries(fields)) {
          const member = memberName(name)
          if (!/^[a-z][A-Za-z0-9]{0,63}$/.test(name) || cppKeywords.has(member)) {
            return yield* fail(`${path}/${name}`, "unsupported native property identifier")
          }
          if (members.has(member)) return yield* fail(`${path}/${name}`, "native property member collision")
          members.add(member)
          properties.push({
            name,
            member,
            optional: !required.includes(name),
            node: yield* node(field, `${path}/${name}`, depth + 1, `${typeName}${pascalCase(name)}`, false)
          })
        }
        // Objects may share a name only when they hold the same fields, by their
        // JSON names too, so that encoding a merged struct loses nothing.
        yield* claim(
          typeName,
          `struct ${
            properties.map((property) => `${property.name}${property.optional ? "?" : ""}:${property.node.type}`)
              .join(",")
          }`,
          path
        )
        shape = { kind: "object", properties }
        type = typeName
      } else {
        const kind = input["type"]
        if (kind !== "string" && kind !== "number" && kind !== "boolean" && kind !== "null") {
          return yield* fail(path, "unsupported native shape")
        }
        if (kind === "string" && checks.patterns.length === 0) {
          return yield* fail(path, "native string requires a finite anchored ASCII pattern")
        }
        shape = { kind }
        type = scalarType[kind]
      }
      // Retain reference edges in the height so caching never shortens a
      // reachable definition path when the same subtree is reused deeper.
      const children = shape.kind === "object"
        ? shape.properties.map((property) => property.node)
        : shape.kind === "union"
        ? shape.branches
        : shape.kind === "array"
        ? [shape.item]
        : []
      const height = children.reduce((maximum, child) => Math.max(maximum, child.height + 1), 0)
      const result: NativeNode = { index, shape, type, checks, height }
      nodes.push(result)
      return result
    }
  )
  const root = yield* node(document, "$", 0, "Persona", true)
  return { root, nodes }
})

// Nodes come children first, so each declaration follows what it uses. A
// struct shared by several branches is declared once.
const declarations = (nodes: ReadonlyArray<NativeNode>): string => {
  const declared = new Set<string>()
  return nodes.flatMap((node) => {
    if (declared.has(node.type)) return []
    const declaration = declarationOf(node)
    if (declaration === "") return []
    declared.add(node.type)
    return [declaration]
  }).join("\n")
}
const declarationOf = (node: NativeNode): string => {
  if (node.shape.kind === "object") {
    return `struct ${node.type} {\n${
      node.shape.properties.map((property) =>
        `  ${property.optional ? `std::optional<${property.node.type}>` : property.node.type} ${property.member}{};`
      ).join("\n")
    }\n};\n`
  }
  // A union named in the header, the root's Persona included, is a variant
  // only when its branches differ; otherwise its name is its single
  // struct's, declared above. Unnamed variants are written out where used.
  if (
    node.shape.kind === "union" && !node.type.startsWith("std::") &&
    new Set(node.shape.branches.map((branch) => branch.type)).size > 1
  ) {
    return `using ${node.type} = std::variant<${
      [...new Set(node.shape.branches.map((branch) => branch.type))].join(", ")
    }>;\n`
  }
  return ""
}
const error = (reason: string) => `return base::unexpected(PersonaValidationError{path, ${cppString(reason)}});`
const decoder = (node: NativeNode): string => {
  const lines: Array<string> = [
    `base::expected<${sourceType(node)}, PersonaValidationError> ${
      decodeName(node)
    }(const base::Value& input, const std::string& path) {`
  ]
  const append = (line: string) => lines.push(`  ${line}`)
  switch (node.shape.kind) {
    case "string":
      append(`if (!input.is_string()) ${error("Expected a string")}`)
      append("const auto& value = input.GetString();")
      if (typeof node.shape.literal === "string") {
        append(
          `if (value != std::string_view(${cppString(node.shape.literal)}, ${node.shape.literal.length})) ${
            error("Expected the declared string value")
          }`
        )
      }
      for (const [index, pattern] of node.checks.patterns.entries()) {
        append(
          `static const base::NoDestructor<re2::RE2> pattern${index}(${cppString(pattern.source)}, PatternOptions());`
        )
        append(`if (!pattern${index}->ok()) ${error("The generated pattern is unavailable")}`)
        append(
          `if (value.size() > ${pattern.maximumBytes} || !re2::RE2::FullMatch(value, *pattern${index})) ${
            error("The string does not match its bounded expression")
          }`
        )
      }
      append("return value;")
      break
    case "number":
      append(`if (!input.is_int() && !input.is_double()) ${error("Expected a number")}`)
      append("const double value = input.GetDouble();")
      append(`if (!std::isfinite(value)) ${error("Expected a finite number")}`)
      if (typeof node.shape.literal === "number") {
        append(`if (value != ${cppNumber(node.shape.literal)}) ${error("Expected the declared numeric value")}`)
      }
      if (node.checks.integer) append(`if (std::floor(value) != value) ${error("Expected an integer")}`)
      if (node.checks.minimum !== undefined) {
        append(`if (value < ${cppNumber(node.checks.minimum)}) ${error("The number is below its minimum")}`)
      }
      if (node.checks.maximum !== undefined) {
        append(`if (value > ${cppNumber(node.checks.maximum)}) ${error("The number exceeds its maximum")}`)
      }
      append("return value;")
      break
    case "boolean":
      append(`if (!input.is_bool()) ${error("Expected a boolean")}`)
      if (typeof node.shape.literal === "boolean") {
        append(`if (input.GetBool() != ${node.shape.literal}) ${error("Expected the declared boolean value")}`)
      }
      append("return input.GetBool();")
      break
    case "null":
      append(`if (!input.is_none()) ${error("Expected null")}`)
      append("return std::monostate{};")
      break
    case "object":
      append(`if (!input.is_dict()) ${error("Expected a closed object")}`)
      append("const auto& object = input.GetDict();")
      append("for (const auto entry : object) {")
      append(
        `  if (${node.shape.properties.map((property) => `entry.first != ${cppString(property.name)}`).join(" && ")}) ${
          error("An undeclared property is present")
        }`
      )
      append("}")
      append(`${sourceType(node)} value{};`)
      for (const property of node.shape.properties) {
        append(`const auto* field_${property.member} = object.Find(${cppString(property.name)});`)
        if (!property.optional) {
          append(
            `if (field_${property.member} == nullptr) return base::unexpected(PersonaValidationError{path + ${
              cppString(`/${property.name}`)
            }, "A required property is absent"});`
          )
        }
        append(`if (field_${property.member} != nullptr) {`)
        append(
          `  auto decoded = ${decodeName(property.node)}(*field_${property.member}, path + ${
            cppString(`/${property.name}`)
          });`
        )
        append("  if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));")
        append(`  value.${property.member} = std::move(*decoded);`)
        append("}")
      }
      for (const relation of node.checks.relations) {
        append(
          `if (!(value.${memberName(relation.left)} ${relation.operator === "atMost" ? "<=" : "=="} value.${
            memberName(relation.right)
          })) ${error(`Required relation ${relation.left} ${relation.operator} ${relation.right} does not hold`)}`
        )
      }
      append("return value;")
      break
    case "array": {
      const { maxItems = 0, minItems = 0 } = node.checks
      append(`if (!input.is_list()) ${error("Expected a list")}`)
      append("const auto& list = input.GetList();")
      append(
        `if (list.size() < ${minItems} || list.size() > ${maxItems}) ${error("The list has too few or too many items")}`
      )
      append(`${sourceType(node)} value;`)
      append("value.reserve(list.size());")
      append("for (std::size_t index = 0; index < list.size(); ++index) {")
      append(`  auto decoded = ${decodeName(node.shape.item)}(list[index], path + "/" + base::NumberToString(index));`)
      append("  if (!decoded.has_value()) return base::unexpected(std::move(decoded.error()));")
      append("  value.push_back(std::move(*decoded));")
      append("}")
      if (node.checks.uniqueItems) {
        append("for (std::size_t first = 0; first < value.size(); ++first) {")
        append("  for (std::size_t second = first + 1; second < value.size(); ++second) {")
        append(`    if (value[first] == value[second]) ${error("The list repeats an item")}`)
        append("  }")
        append("}")
      }
      append("return value;")
      break
    }
    case "union": {
      const types = [...new Set(node.shape.branches.map((branch) => branch.type))]
      if (node.shape.exclusive) {
        append(`std::optional<${sourceType(node)}> value;`)
        append("std::size_t matches = 0;")
      }
      for (const branch of node.shape.branches) {
        append(`if (auto decoded = ${decodeName(branch)}(input, path); decoded.has_value()) {`)
        const value = types.length === 1
          ? "std::move(*decoded)"
          : `${sourceType(node)}{std::in_place_index<${types.indexOf(branch.type)}>, std::move(*decoded)}`
        if (node.shape.exclusive) {
          append(`  value = ${value};`)
          append("  ++matches;")
        } else append(`  return ${value};`)
        append("}")
      }
      if (node.shape.exclusive) {
        append(`if (matches != 1) ${error("The value must fit exactly one branch")}`)
        append("return std::move(*value);")
      } else append(error("The value fits no supported branch"))
      break
    }
  }
  lines.push("}")
  return lines.join("\n") + "\n"
}
const encoder = (node: NativeNode): string => {
  const lines = [
    `base::Value ${encodeName(node)}(const ${sourceType(node)}&${node.shape.kind === "null" ? "" : " value"}) {`
  ]
  if (node.shape.kind === "null") lines.push("  return base::Value();")
  else if (node.shape.kind === "object") {
    lines.push("  base::DictValue object;")
    for (const property of node.shape.properties) {
      if (property.optional) {
        lines.push(
          `  if (value.${property.member}.has_value()) object.Set(${cppString(property.name)}, ${
            encodeName(property.node)
          }(*value.${property.member}));`
        )
      } else {lines.push(
          `  object.Set(${cppString(property.name)}, ${encodeName(property.node)}(value.${property.member}));`
        )}
    }
    lines.push("  return base::Value(std::move(object));")
  } else if (node.shape.kind === "array") {
    lines.push("  base::ListValue list;")
    lines.push(`  for (const auto& item : value) list.Append(${encodeName(node.shape.item)}(item));`)
    lines.push("  return base::Value(std::move(list));")
  } else if (node.shape.kind === "union") {
    const branches = encoderChildren(node)
    const first = branches[0]
    if (branches.length === 1 && first !== undefined) lines.push(`  return ${encodeName(first)}(value);`)
    else {
      lines.push("  return std::visit([](const auto& selected) -> base::Value {")
      for (const [index, branch] of branches.entries()) {
        lines.push(
          `    ${index === 0 ? "if" : "else if"} constexpr (std::is_same_v<std::decay_t<decltype(selected)>, ${
            sourceType(branch)
          }>) return ${encodeName(branch)}(selected);`
        )
      }
      lines.push("  }, value);")
    }
  } else lines.push("  return base::Value(value);")
  lines.push("}")
  return lines.join("\n") + "\n"
}

/**
 * Generate native transport structures and lossless codecs from the same checked
 * definition as JSON Schema. Unsupported native constructs fail with their path;
 * no field/check is silently omitted. These artifacts do not apply a Persona,
 * compare runtime versions or qualify a device/resource/library entry.
 */
export const generatePersonaNative = Effect.fn("PersonaNativeGeneration.generate")(function*(definition: Schema.Top) {
  const document = yield* generatePersonaJsonSchema(definition)
  const { root, nodes } = yield* compile(document.schema)
  const encodedNodes = new Set<number>()
  const includeEncoder = (node: NativeNode): void => {
    if (encodedNodes.has(node.index)) return
    encodedNodes.add(node.index)
    for (const child of encoderChildren(node)) includeEncoder(child)
  }
  includeEncoder(root)
  const schemaIdentity = createHash("sha256").update(JSON.stringify(document.schema)).digest("hex")
  const header = `// SPDX-License-Identifier: AGPL-3.0-only
// Generated from the authoritative Effect Schema. Do not edit by hand.
#ifndef XRIO_COMMON_PERSONA_H_
#define XRIO_COMMON_PERSONA_H_
#include <optional>
#include <string>
#include <string_view>
#include <variant>
${nodes.some((node) => node.shape.kind === "array") ? "#include <vector>\n" : ""}#include "base/types/expected.h"
#include "base/values.h"
namespace xrio {
// Decoding retains the failing location without copying untrusted values.
struct PersonaValidationError { std::string path; std::string reason; };
${declarations(nodes)}${
    root.type === "Persona" ? "" : `using Persona = ${root.type};\n`
  }// Decode structural data before any resource or Session admission.
base::expected<Persona, PersonaValidationError> DecodePersona(const base::Value& input);
// Encode a decoded value without turning absence into an unavailable measurement.
base::Value EncodePersona(const Persona& value);
// Identifies the exact authoritative definition compiled into these codecs.
std::string_view PersonaSchemaIdentity();
}  // namespace xrio
#endif  // XRIO_COMMON_PERSONA_H_
`
  const source = `// SPDX-License-Identifier: AGPL-3.0-only
// Generated from the authoritative Effect Schema. Do not edit by hand.
#include "xrio/common/persona.h"
#include <cmath>
#include <cstddef>
#include <limits>
#include <type_traits>
#include <utility>
#include "base/no_destructor.h"
${
    nodes.some((node) => node.shape.kind === "array")
      ? "#include \"base/strings/string_number_conversions.h\"\n"
      : ""
  }#include "third_party/re2/src/re2/re2.h"
namespace xrio {
namespace {
static_assert(std::numeric_limits<double>::is_iec559 && std::numeric_limits<double>::digits == 53);
${
    nodes.some((node) => node.checks.patterns.length > 0) ?
      `re2::RE2::Options PatternOptions() {
  re2::RE2::Options options;
  options.set_log_errors(false);
  options.set_max_mem(16 * 1024 * 1024);
  return options;
}
` :
      ""
  }
${nodes.map((node) => decoder(node) + (encodedNodes.has(node.index) ? "\n" + encoder(node) : "")).join("\n")}
}  // namespace
base::expected<Persona, PersonaValidationError> DecodePersona(const base::Value& input) { return ${
    decodeName(root)
  }(input, "$"); }
base::Value EncodePersona(const Persona& value) { return ${encodeName(root)}(value); }
std::string_view PersonaSchemaIdentity() { return "${schemaIdentity}"; }
}  // namespace xrio
`
  return { header, source, schemaIdentity } satisfies NativePersonaArtifacts
})

/**
 * Writes `persona.h` and `persona.cc` into `directory` from the Persona schema; given `--check`, writes
 * nothing and fails when either differs from what it would write, so that a hand edit fails CI.
 */
export const runPersonaGeneration = Effect.fn("PersonaNativeGeneration.run")(function*(
  argumentsValues: ReadonlyArray<string>,
  directory: string
) {
  const mode = yield* decodeGeneratorMode(argumentsValues)
  const path = yield* Path.Path
  const artifacts = yield* generatePersonaNative(Persona)
  yield* writeOrCheckGeneratedFiles(mode, [
    { path: path.join(directory, "persona.h"), content: artifacts.header },
    { path: path.join(directory, "persona.cc"), content: artifacts.source }
  ], "pnpm --filter @xrio-dev/driver generate:persona")
  return yield* Console.log(`Native Persona definition ${artifacts.schemaIdentity}`)
})
