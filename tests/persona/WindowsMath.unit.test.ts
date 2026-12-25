// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { implemented, type Surface } from "./implemented.ts"
import {
  areaSurfaces,
  describeRow,
  functionSurfaces,
  type MathFunction,
  type MathRow,
  notRecorded,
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
        [["hypotf"], ["M 0 0 L 3 4"], notRecorded, "4014000000000000"],
        [["sin", "hypotf"], ["M 0 0 A 3 5 10 0 1 7 7"], notRecorded, "4020000000000000", ["transforms"]]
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

  it("runs no row whose value for either system is not recorded, whatever is listed", () => {
    assert.isTrue(runs(everySurface))
    assert.isFalse(runs(everySurface, { windows: notRecorded }))
    assert.isFalse(runs(everySurface, { linux: notRecorded }))
  })

  it("runs no row with the surfaces implemented today", () => {
    assert.deepStrictEqual(windowsMathRows.filter(runsWith(implemented)), [])
  })
})

describe("windowsMathRows", () => {
  const double = /^[0-9a-f]{16}$/
  const hash = /^[0-9a-f]{8}$/

  it("gives every number as a double's 16 hexadecimal digits, and every value as its read reports it", () => {
    for (const row of windowsMathRows) {
      const scene = row.area === "webAudio" || row.area === "resampling"
      const numbers = scene ? [] : row.read.startsWith("path") ? row.arguments.slice(1) : row.arguments
      for (const argument of numbers) assert.match(argument, double, describeRow(row))
      const form = scene && row.read !== "compressorReduction" ? hash : double
      for (const value of [row.windows, row.linux] as const) {
        if (value !== notRecorded) assert.match(value, form, describeRow(row))
      }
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
