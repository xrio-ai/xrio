// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { PersonaGraphics, PersonaOperatingSystem } from "@xrio/contract"
import { readFileSync } from "node:fs"

// Xrio Browser decodes a Session's graphics against its own copy of the
// Persona schema's bounds. A Persona whose operating system or vendor is
// outside that copy gets no graphics, so its contexts present the host's GPU
// without an error; any other value outside it fails the GPU service's check
// and stops the GPU process.
const source = readFileSync(new URL("../../browser/xrio/common/session_graphics.cc", import.meta.url), "utf8")

/** The initializer of a C++ `constexpr std::array` named `name` in `text`, as written. */
const initializer = (name: string, text = source) => {
  const body = new RegExp(`constexpr std::array<[^;]*>\\s+${name} = \\{([^;]*)\\};`).exec(text)?.[1]
  assert.isDefined(body, name)
  return body
}
const numbers = (name: string) => [...initializer(name).matchAll(/\b\d+\b/g)].map(([value]) => Number(value))
const strings = (name: string) => [...initializer(name).matchAll(/"([^"]*)"/g)].map(([, value]) => value ?? "")

const sorted = <T extends string | number>(values: ReadonlyArray<T>) =>
  [...new Set(values)].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))

const { gpu, webgl, webgpu } = PersonaGraphics.fields

describe("Session graphics", () => {
  it("knows the operating systems and vendors the Persona schema admits, and no others", () => {
    const operatingSystems = [...source.matchAll(/\{OperatingSystem::k\w+, "(\w+)"\}/g)].map(([, name]) => name ?? "")
    assert.deepStrictEqual(
      sorted(operatingSystems),
      sorted(PersonaOperatingSystem.members.map((member) => member.fields.name.literal))
    )
    // The vendors that decode, and the id each one's case returns, perhaps
    // after a comment.
    const decoded = [...initializer("kVendors").matchAll(/Vendor::(k\w+)/g)].map(([, name]) => name ?? "")
    const cases = new Map(
      [...source.matchAll(/case Vendor::(k\w+):(?:\s*\/\/[^\n]*)*\s*return (0x[0-9a-f]+);/g)].map((
        [, name, id]
      ) => [name ?? "", Number(id)])
    )
    assert.deepStrictEqual(sorted(decoded), sorted([...cases.keys()]))
    assert.deepStrictEqual(sorted(decoded.map((name) => cases.get(name) ?? 0)), sorted(gpu.fields.vendorId.literals))
  })

  it("decodes the sample counts, subgroup sizes and optional features the Persona schema admits", () => {
    assert.deepStrictEqual(sorted(numbers("kMaxSamples")), sorted(webgl.fields.maxSamples.literals))
    const [adapter] = webgpu.members
    assert.deepStrictEqual(sorted(numbers("kSubgroupSizes")), sorted(adapter.fields.subgroupMinSize.literals))
    assert.deepStrictEqual(sorted(numbers("kSubgroupSizes")), sorted(adapter.fields.subgroupMaxSize.literals))
    assert.deepStrictEqual(sorted(strings("kOptionalFeatures")), sorted(adapter.fields.optionalFeatures.value.literals))
  })

  // The adapter presents an optional feature only through its own table of
  // names and Dawn's features, which leaves out, without an error, any feature
  // the decoder admits and the table lacks.
  it("presents on the adapter each optional feature the Persona schema admits, as Dawn names it", () => {
    const presenting = readFileSync(new URL("../../browser/xrio/gpu/session_webgpu.cc", import.meta.url), "utf8")
    const rows = [...initializer("kOptionalFeatures", presenting).matchAll(/\{"([^"]+)",\s*WGPUFeatureName_(\w+)\}/g)]
      .map(([, name, feature]) => ({
        name: name ?? "",
        feature: feature ?? ""
      }))
    const [adapter] = webgpu.members
    assert.deepStrictEqual(sorted(rows.map(({ name }) => name)), sorted(adapter.fields.optionalFeatures.value.literals))
    // Dawn's enumerator spells the WebGPU name without its hyphens.
    for (const { name, feature } of rows) {
      assert.strictEqual(feature.toLowerCase(), name.replaceAll("-", ""), name)
    }
  })
})
