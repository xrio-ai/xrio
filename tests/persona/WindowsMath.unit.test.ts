// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { createContext, runInContext } from "node:vm"
import type { Surface } from "./implemented.ts"
import {
  areaSurfaces,
  describeRow,
  functionSurfaces,
  mathEncoding,
  type MathFunction,
  type MathRead,
  type MathRow,
  rowsOf,
  runsWith
} from "./WindowsMath.ts"
import { windowsMathRows } from "./WindowsMathRows.ts"

/** `log(2)` read through CSS, recorded on both systems, with what `changes` changes. */
const logRow = (changes: Partial<MathRow> = {}): MathRow => ({
  read: "cssLog",
  area: "css",
  alsoThrough: [],
  functions: ["log"],
  arguments: ["4000000000000000"],
  windows: "3fe62e42fefa39ef",
  linux: "3fe62e42fefa39ef",
  ...changes
})

const runs = (surfaces: ReadonlyArray<Surface>, changes: Partial<MathRow> = {}) =>
  runsWith(new Set(surfaces))(logRow(changes))

const everySurface = [...Object.values(functionSurfaces), ...Object.values(areaSurfaces)]

describe("rowsOf", () => {
  it("gives each row its read's area, and the other areas it names", () => {
    assert.deepStrictEqual(
      rowsOf("pathLength", [
        [["hypotf"], ["M 0 0 L 3 4"], "4014000000000000", "4014000000000000"],
        [["sin", "hypotf"], ["M 0 0 A 3 5 10 0 1 7 7"], "4020000000000000", "4020000000000000", ["transforms"]]
      ]).map(({ area, alsoThrough }) => ({ area, alsoThrough })),
      [{ area: "svgPaths", alsoThrough: [] }, { area: "svgPaths", alsoThrough: ["transforms"] }]
    )
  })
})

describe("runsWith", () => {
  it("runs a row once its area's and every one of its functions' surfaces are listed", () => {
    assert.isTrue(runs(["windowsMathCss", "windowsMathLog"]))
    assert.isFalse(runs(["windowsMathLog"]))
    assert.isFalse(runs(["windowsMathCss"]))
    assert.isFalse(runs(["windowsMathTransforms", "windowsMathLog"]))
    const compressor = { read: "audioChannel", area: "webAudio", functions: ["log2f", "powf", "sin", "exp"] } as const
    assert.isFalse(runs(["windowsMathWebAudio", "windowsMathLog2f", "windowsMathPowf", "windowsMathSin"], compressor))
    assert.isTrue(
      runs(
        ["windowsMathWebAudio", "windowsMathLog2f", "windowsMathPowf", "windowsMathSin", "windowsMathExp"],
        compressor
      )
    )
  })

  it("runs a row through another area only once that area's surface is listed too", () => {
    const arc = { read: "pathLength", area: "svgPaths", alsoThrough: ["transforms"], functions: ["sin"] } as const
    assert.isFalse(runs(["windowsMathSvgPaths", "windowsMathSin"], arc))
    assert.isTrue(runs(["windowsMathSvgPaths", "windowsMathTransforms", "windowsMathSin"], arc))
  })

  it("runs no row while no surface of its own is listed, and every row once all are", () => {
    const fixture = rowsOf("cssLog", [
      [["log"], ["4000000000000000"], "3fe62e42fefa39ef", "3fe62e42fefa39ef"],
      [["log"], ["4024000000000000"], "40026bb1bbb55516", "40026bb1bbb55516"]
    ]).concat(rowsOf("audioChannel", [
      [["log2f", "exp2f"], ["detune", "0"], "0".repeat(64), "1".repeat(64)]
    ]))
    assert.deepStrictEqual(fixture.filter(runsWith(new Set<Surface>(["audio", "graphics", "linuxAudio"]))), [])
    assert.deepStrictEqual(fixture.filter(runsWith(new Set(everySurface))).map(describeRow), [
      "cssLog(4000000000000000)",
      "cssLog(4024000000000000)",
      "audioChannel(detune, 0)"
    ])
  })
})

describe("the surfaces", () => {
  it("name each function and each area by a surface of its own", () => {
    assert.strictEqual(everySurface.length, 27)
    assert.strictEqual(new Set(everySurface).size, everySurface.length)
  })
})

/** A double's bits in hexadecimal, as the math page writes them. */
const bits = (value: number) => {
  const view = new DataView(new ArrayBuffer(8))
  view.setFloat64(0, value)
  return view.getBigUint64(0).toString(16).padStart(16, "0")
}

describe("cssDecode", () => {
  // The page's own decoding, run as the page runs it.
  const page = createContext()
  runInContext(mathEncoding, page)
  const cssDecode = (near: string, z: number) =>
    Schema.decodeUnknownSync(Schema.String)(runInContext(`cssDecode(${JSON.stringify(near)}, ${z})`, page))
  const cssScale = (near: string) =>
    Schema.decodeUnknownSync(Schema.Struct({ scale: Schema.Number, subtrahend: Schema.Number }))(
      runInContext(`cssScale(${JSON.stringify(near)})`, page)
    )
  // z-index's integer for a calc whose result is `value`, as Blink rounds it, half up.
  const zOf = (near: string, value: number) => {
    const { scale, subtrahend } = cssScale(near)
    return Math.floor(value * scale - subtrahend + 0.5)
  }

  it("reads back the result exactly, a step below a power of two too", () => {
    for (const value of [Math.LN2, -8, 1, 1024, 1e-290, 1.5e299]) {
      const near = bits(value)
      for (const read of [value, value * (1 + Number.EPSILON), value * (1 - Number.EPSILON / 2)]) {
        assert.strictEqual(cssDecode(near, zOf(near, read)), bits(read), `${value} ${read}`)
      }
    }
  })

  it("reads a NaN calc's 0 and an out-of-range calc's limit as a value far from the one expected", () => {
    const near = bits(Math.LN2)
    for (const z of [0, 2147483647, -2147483648]) assert.notStrictEqual(cssDecode(near, z), near, String(z))
  })
})

describe("cssLiteral", () => {
  // The page's own writing of a number into CSS, run as the page runs it.
  const page = createContext()
  runInContext(mathEncoding, page)
  const cssLiteral = (value: number) =>
    Schema.decodeUnknownSync(Schema.String)(runInContext(`cssLiteral(${String(value)})`, page))
  // Blink clamps a number written in CSS to the float range.
  const floatMax = 3.4028234663852886e38

  it("writes a number up to 2^100 as JavaScript writes it", () => {
    for (const value of [0, 1.5, -8, 1e30, 2 ** 100, -(2 ** 100)]) assert.strictEqual(cssLiteral(value), String(value))
  })

  it("writes a larger number as an exact product of numbers inside the float range", () => {
    for (const value of [2 ** 100 * 1.5, 3.7e38, 1e208, -1e300, 2 ** 716, Number.MAX_VALUE]) {
      const factors = cssLiteral(value).replace(/^\(|\)$/g, "").split(" * ").map(Number)
      for (const factor of factors) assert.isBelow(Math.abs(factor), floatMax, String(value))
      assert.strictEqual(factors.reduce((product, factor) => product * factor), value)
    }
  })
})

describe("windowsMathRows", () => {
  const double = /^[0-9a-f]{16}$/
  const hash = /^[0-9a-f]{64}$/
  const scenes = new Set<MathRead>(["audioChannel", "compressorReduction", "analyserFrequencies", "decodedAudio"])
  const hashed = new Set<MathRead>([
    "audioChannel",
    "analyserFrequencies",
    "decodedAudio",
    "biquadResponse",
    "compressorRender"
  ])

  it("gives every number as a double's 16 hexadecimal digits, and every value as its read reports it", () => {
    for (const row of windowsMathRows) {
      const numbers = scenes.has(row.read) ? [] : row.read.startsWith("path") ? row.arguments.slice(1) : row.arguments
      for (const argument of numbers) assert.match(argument, double, describeRow(row))
      const form = hashed.has(row.read) ? hash : double
      for (const value of [row.windows, row.linux]) assert.match(value, form, describeRow(row))
    }
  })

  it("reads every function and passes through every area", () => {
    const functions = new Set<MathFunction>(windowsMathRows.flatMap((each) => each.functions))
    assert.sameMembers([...functions], Object.keys(functionSurfaces))
    assert.sameMembers([...new Set(windowsMathRows.map((each) => each.area))], Object.keys(areaSurfaces))
  })

  it("holds each row once", () => {
    const names = windowsMathRows.map(describeRow)
    assert.strictEqual(new Set(names).size, names.length)
  })
})
