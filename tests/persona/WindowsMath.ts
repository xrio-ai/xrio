// SPDX-License-Identifier: AGPL-3.0-only
import type { Surface } from "./implemented.ts"

/**
 * A C library math function whose results a page can read exactly. Windows'
 * C runtime gives other last bits than glibc for some inputs, so a Windows
 * Session's renderer computes each with a port of Windows' own. A name that
 * ends in `f` is the float function.
 */
export type MathFunction =
  | "log"
  | "log2"
  | "exp"
  | "pow"
  | "hypot"
  | "sin"
  | "cos"
  | "tan"
  | "asin"
  | "acos"
  | "atan"
  | "atan2"
  | "log2f"
  | "exp2f"
  | "powf"
  | "hypotf"
  | "sinf"
  | "cosf"
  | "tanf"
  | "acosf"
  | "atan2f"

/**
 * The browser code through which a page reaches a function: CSS math
 * functions, transforms (DOMMatrix, canvas transforms and CSS `sin()` and
 * `cos()`, which share their code), SVG path geometry, script's `Math.pow`
 * and `**`, Web Audio rendering, and audio resampling. Each area's calls go
 * to the Session's library apart, so a function gives Windows' results in one
 * area before another.
 */
export type MathArea = "css" | "transforms" | "svgPaths" | "scriptPow" | "webAudio" | "resampling"

/** Each function's surface, listed once a Windows Session computes it as Windows does. */
export const functionSurfaces: { readonly [F in MathFunction]: Surface } = {
  log: "windowsMathLog",
  log2: "windowsMathLog2",
  exp: "windowsMathExp",
  pow: "windowsMathPow",
  hypot: "windowsMathHypot",
  sin: "windowsMathSin",
  cos: "windowsMathCos",
  tan: "windowsMathTan",
  asin: "windowsMathAsin",
  acos: "windowsMathAcos",
  atan: "windowsMathAtan",
  atan2: "windowsMathAtan2",
  log2f: "windowsMathLog2f",
  exp2f: "windowsMathExp2f",
  powf: "windowsMathPowf",
  hypotf: "windowsMathHypotf",
  sinf: "windowsMathSinf",
  cosf: "windowsMathCosf",
  tanf: "windowsMathTanf",
  acosf: "windowsMathAcosf",
  atan2f: "windowsMathAtan2f"
}

/** Each area's surface, listed once its calls go to the Session's library. */
export const areaSurfaces: { readonly [A in MathArea]: Surface } = {
  css: "windowsMathCss",
  transforms: "windowsMathTransforms",
  svgPaths: "windowsMathSvgPaths",
  scriptPow: "windowsMathScriptPow",
  webAudio: "windowsMathWebAudio",
  resampling: "windowsMathResampling"
}

/**
 * How the math page reads a row's value, by area, with the row's arguments.
 * A number is written as its double's bits in hexadecimal, 16 digits.
 *
 * CSS (`css`, and `cssSin` and `cssCos` in `transforms`): the CSS function of
 * its arguments, `log(x)`, `log(x, 2)`, `exp(x)`, `pow(x, y)`, `hypot(x, y)`,
 * `tan(x deg)`, `asin(x) / 1deg`, `acos(x) / 1deg`, `atan(x) / 1deg`,
 * `atan2(y, x) / 1deg`, `sin(x deg)` or `cos(x deg)`, read exactly through
 * an integer property: `z-index: calc(f * S - (M - 2^20))`, where S is a
 * power of two that makes the row's Linux value M / S, with M an even integer
 * below 2^54. The integer read back is 2^20 plus the result's distance from
 * M / S in half steps of its last bit, which also counts a step down from a
 * power of two; a calc that gives NaN reads 0, and one out of range reads
 * the integers' limit, so neither reads as a result near M / S. Blink clamps
 * a CSS number to the float range, so an argument or an S past 2^100 is
 * written as its scaled significand times powers of two, an exact product
 * whose factors stay inside it.
 *
 * Transforms: `new DOMMatrix().rotate(x)`'s `a` and `b`, `skewX(x)`'s `c`,
 * `rotateFromVector(x, y)`'s `a` and `b`, and a canvas's `getTransform()`
 * after `rotate(x)`, its `a` and `b`. Script: `Math.pow(x, y)` and `x ** y`.
 *
 * SVG paths: the total length of `M 0 0 L x y` and the point at a fraction f
 * of it (`lineLength`, `linePointX`, `linePointY`, with x, y and f), and of a
 * path whose data is the first argument (`pathLength`, `pathPointX`,
 * `pathPointY`, with f second). A length or a coordinate is a float, read as
 * the double it equals.
 *
 * Web Audio and resampling: a scene the page renders, named by the first
 * argument: an offline render's channel, named by the second, and a
 * compressor's reduction after it, an analyser's float frequency data, or a
 * small WAV file decoded at another sample rate; and, with a number, a
 * biquad filter's frequency response at that detune, or a compressor's
 * render at that threshold. Samples are compared by the SHA-256 of their
 * bytes, 64 hexadecimal digits.
 */
export type MathRead =
  | "cssLog"
  | "cssLog2"
  | "cssExp"
  | "cssPow"
  | "cssHypot"
  | "cssTan"
  | "cssAsin"
  | "cssAcos"
  | "cssAtan"
  | "cssAtan2"
  | "cssSin"
  | "cssCos"
  | "matrixRotateA"
  | "matrixRotateB"
  | "matrixSkewXC"
  | "matrixRotateFromVectorA"
  | "matrixRotateFromVectorB"
  | "canvasRotateA"
  | "canvasRotateB"
  | "mathPow"
  | "exponentiation"
  | "lineLength"
  | "linePointX"
  | "linePointY"
  | "pathLength"
  | "pathPointX"
  | "pathPointY"
  | "audioChannel"
  | "compressorReduction"
  | "analyserFrequencies"
  | "decodedAudio"
  | "biquadResponse"
  | "compressorRender"

/** The area each read passes through. */
const readAreas: { readonly [R in MathRead]: MathArea } = {
  cssLog: "css",
  cssLog2: "css",
  cssExp: "css",
  cssPow: "css",
  cssHypot: "css",
  cssTan: "css",
  cssAsin: "css",
  cssAcos: "css",
  cssAtan: "css",
  cssAtan2: "css",
  cssSin: "transforms",
  cssCos: "transforms",
  matrixRotateA: "transforms",
  matrixRotateB: "transforms",
  matrixSkewXC: "transforms",
  matrixRotateFromVectorA: "transforms",
  matrixRotateFromVectorB: "transforms",
  canvasRotateA: "transforms",
  canvasRotateB: "transforms",
  mathPow: "scriptPow",
  exponentiation: "scriptPow",
  lineLength: "svgPaths",
  linePointX: "svgPaths",
  linePointY: "svgPaths",
  pathLength: "svgPaths",
  pathPointX: "svgPaths",
  pathPointY: "svgPaths",
  audioChannel: "webAudio",
  compressorReduction: "webAudio",
  analyserFrequencies: "webAudio",
  decodedAudio: "resampling",
  biquadResponse: "webAudio",
  compressorRender: "webAudio"
}

/** One read of one or more functions, with the value each system's own library gives it. */
export interface MathRow {
  readonly read: MathRead
  /** The area of its read. */
  readonly area: MathArea
  /** Other areas whose code it also passes through, as a path's arc goes through a rotation's. */
  readonly alsoThrough: ReadonlyArray<MathArea>
  /** Every function whose result the value depends on, but those exact everywhere, as `log2(2)`. */
  readonly functions: ReadonlyArray<MathFunction>
  readonly arguments: ReadonlyArray<string>
  /** What Chrome on Windows reads, as `MathRead` says: on x86 with FMA3, with Windows' C runtime. */
  readonly windows: string
  /** What Chrome on Linux reads, as `MathRead` says, with glibc. */
  readonly linux: string
}

/** A row as `rowsOf` takes it: its functions, arguments, Windows value and Linux value, and other areas. */
type Entry = readonly [
  functions: ReadonlyArray<MathFunction>,
  arguments: ReadonlyArray<string>,
  windows: string,
  linux: string,
  alsoThrough?: ReadonlyArray<MathArea>
]

/** The rows of one read. */
export const rowsOf = (read: MathRead, entries: ReadonlyArray<Entry>): ReadonlyArray<MathRow> =>
  entries.map(([functions, args, windows, linux, alsoThrough = []]) => ({
    read,
    area: readAreas[read],
    alsoThrough,
    functions,
    arguments: args,
    windows,
    linux
  }))

/**
 * Whether a row runs with these surfaces listed: its area's, every other
 * area's it passes through and every one of its functions'. So a function's
 * rows in an area switch on once the
 * function's port is in and the area's calls go to it.
 */
export const runsWith = (surfaces: ReadonlySet<Surface>) => (row: MathRow): boolean =>
  [row.area, ...row.alsoThrough].every((area) => surfaces.has(areaSurfaces[area])) &&
  row.functions.every((name) => surfaces.has(functionSurfaces[name]))

/** A row as the failure names it: its read and arguments. */
export const describeRow = (row: MathRow): string => `${row.read}(${row.arguments.join(", ")})`

/**
 * Declares `fromBits`, `bitsOf`, `cssDecode` and `cssLiteral`, by which the
 * math page turns a row's bits into a number and back, a CSS read's integer
 * into the value it read, and a number into CSS that Blink reads exactly; the
 * unit tests read them too.
 */
export const mathEncoding = `const mathView = new DataView(new ArrayBuffer(8))
function fromBits(text) {
  mathView.setBigUint64(0, BigInt("0x" + text))
  return mathView.getFloat64(0)
}
function bitsOf(value) {
  mathView.setFloat64(0, value)
  return mathView.getBigUint64(0).toString(16).padStart(16, "0")
}
// The integer z-index of calc(expression * S - (M - B)), where M / S is the
// double near the result and S a power of two, gives back the result exactly:
// the product is exact, the difference is exact between doubles within a
// factor of two of each other, and the integer is B plus the result's
// distance from M / S. S makes M an even integer of 54 bits, so that a result
// a step below a power of two, whose last bit is half as large, is a whole
// number from it too. B keeps every such integer away from 0, which a NaN
// calc reads, and from the integers' limits, which one out of range reads.
const cssBias = 2 ** 20
function cssScale(near) {
  const anchor = fromBits(near)
  mathView.setFloat64(0, anchor)
  const scale = 2 ** (1076 - ((mathView.getUint16(0) >> 4) & 0x7ff))
  return { scale, subtrahend: anchor * scale - cssBias }
}
function cssDecode(near, z) {
  const { scale, subtrahend } = cssScale(near)
  return bitsOf((subtrahend + z) / scale)
}
// Blink clamps a number written in CSS to the float range, about 3.4e38, so
// a number past 2^100 is written as its first 61 bits times powers of two of
// at most 2^100 each, a product calc() takes exactly in double.
function cssLiteral(value) {
  if (!(Math.abs(value) > 2 ** 100)) return String(value)
  mathView.setFloat64(0, value)
  const exponent = ((mathView.getUint16(0) >> 4) & 0x7ff) - 1023
  const factors = [String(value / 2 ** (exponent - 60))]
  for (let rest = exponent - 60; rest > 0; rest -= 100) factors.push(String(2 ** Math.min(rest, 100)))
  return "(" + factors.join(" * ") + ")"
}`

/**
 * Declares `readMath(rows)`, which reads each row, given as its read, its
 * arguments and the double near which a CSS read's value lies, and resolves
 * to each row's value as `MathRead` says, or the error that stopped its read.
 * It reads in the page's `#stage`, a positioned element out of sight.
 */
export const readMath = `${mathEncoding}
async function sha256(array) {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(array.buffer, array.byteOffset, array.byteLength))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}
const stage = document.getElementById("stage")
function cssValue(expression, near) {
  const { scale, subtrahend } = cssScale(near)
  const element = document.createElement("div")
  element.style.zIndex = "calc(" + expression + " * " + cssLiteral(scale) + " - " + String(subtrahend) + ")"
  if (element.style.zIndex === "") throw new Error("z-index refused " + expression)
  stage.append(element)
  const z = Number(getComputedStyle(element).zIndex)
  element.remove()
  return cssDecode(near, z)
}
const cssExpressions = {
  cssLog: ([x]) => "log(" + x + ")",
  cssLog2: ([x]) => "log(" + x + ", 2)",
  cssExp: ([x]) => "exp(" + x + ")",
  cssPow: ([x, y]) => "pow(" + x + ", " + y + ")",
  cssHypot: ([x, y]) => "hypot(" + x + ", " + y + ")",
  cssTan: ([x]) => "tan(" + x + "deg)",
  cssAsin: ([x]) => "asin(" + x + ") / 1deg",
  cssAcos: ([x]) => "acos(" + x + ") / 1deg",
  cssAtan: ([x]) => "atan(" + x + ") / 1deg",
  cssAtan2: ([y, x]) => "atan2(" + y + ", " + x + ") / 1deg",
  cssSin: ([x]) => "sin(" + x + "deg)",
  cssCos: ([x]) => "cos(" + x + "deg)"
}
const canvas = document.createElement("canvas").getContext("2d")
const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
stage.append(svg)
function path(data) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", "path")
  element.setAttribute("d", data)
  svg.replaceChildren(element)
  return element
}
const pointAt = (element, fraction) => element.getPointAtLength(element.getTotalLength() * fraction)
const lineData = (x, y) => "M 0 0 L " + x + " " + y
const numericReads = {
  matrixRotateA: ([x]) => new DOMMatrix().rotate(x).a,
  matrixRotateB: ([x]) => new DOMMatrix().rotate(x).b,
  matrixSkewXC: ([x]) => new DOMMatrix().skewX(x).c,
  matrixRotateFromVectorA: ([x, y]) => new DOMMatrix().rotateFromVector(x, y).a,
  matrixRotateFromVectorB: ([x, y]) => new DOMMatrix().rotateFromVector(x, y).b,
  canvasRotateA: ([x]) => { canvas.resetTransform(); canvas.rotate(x); return canvas.getTransform().a },
  canvasRotateB: ([x]) => { canvas.resetTransform(); canvas.rotate(x); return canvas.getTransform().b },
  mathPow: ([x, y]) => Math.pow(x, y),
  exponentiation: ([x, y]) => x ** y,
  lineLength: ([x, y]) => path(lineData(x, y)).getTotalLength(),
  linePointX: ([x, y, fraction]) => pointAt(path(lineData(x, y)), fraction).x,
  linePointY: ([x, y, fraction]) => pointAt(path(lineData(x, y)), fraction).y
}
const pathReads = {
  pathLength: ([data]) => path(data).getTotalLength(),
  pathPointX: ([data, fraction]) => pointAt(path(data), fromBits(fraction)).x,
  pathPointY: ([data, fraction]) => pointAt(path(data), fromBits(fraction)).y
}
const oscillator = (context, type, frequency) => {
  const node = context.createOscillator()
  node.type = type
  node.frequency.value = frequency
  node.start(0)
  return node
}
// A source of 4,096 samples from integer arithmetic alone, so that a scene
// fed by it reaches no oscillator's math.
const samples = (context) => {
  const buffer = context.createBuffer(1, 4096, 44100)
  const data = buffer.getChannelData(0)
  for (let index = 0; index < 4096; index++) data[index] = (((index * 1103) % 4096) - 2048) / 2048
  const node = context.createBufferSource()
  node.buffer = buffer
  node.start(0)
  return node
}
const equalPower = (context, source, cone, position = [1.3, 0.4, -2.1], orientation = [-1, 0, 0]) => {
  const panner = context.createPanner()
  panner.panningModel = "equalpower"
  panner.positionX.value = position[0]
  panner.positionY.value = position[1]
  panner.positionZ.value = position[2]
  if (cone) {
    // Pointing between the inner cone's half angle and the outer's away from
    // the listener, so the cone's gain is computed.
    panner.orientationX.value = orientation[0]
    panner.orientationY.value = orientation[1]
    panner.orientationZ.value = orientation[2]
    panner.coneInnerAngle = 60
    panner.coneOuterAngle = 180
    panner.coneOuterGain = 0.3
  }
  source.connect(panner).connect(context.destination)
}
const analysed = (context, source) => {
  const analyser = context.createAnalyser()
  source.connect(analyser).connect(context.destination)
  return () => {
    const frequencies = new Float32Array(analyser.frequencyBinCount)
    analyser.getFloatFrequencyData(frequencies)
    return { frequencies }
  }
}
// Each scene builds an offline graph of 4,096 frames at 44.1 kHz, with the
// number of channels it names, and may return what to read once it renders.
const scenes = {
  sine440: [1, (c) => { oscillator(c, "sine", 440).connect(c.destination) }],
  sine1234: [1, (c) => { oscillator(c, "sine", 1234.5).connect(c.destination) }],
  square: [1, (c) => { oscillator(c, "square", 440).connect(c.destination) }],
  sawtooth: [1, (c) => { oscillator(c, "sawtooth", 311.1).connect(c.destination) }],
  triangle: [1, (c) => { oscillator(c, "triangle", 523.3).connect(c.destination) }],
  periodic: [1, (c) => {
    const node = c.createOscillator()
    node.setPeriodicWave(c.createPeriodicWave(new Float32Array([0, 0.3, 0.1, 0.05]), new Float32Array([0, 1, 0.5, 0.25])))
    node.frequency.value = 277.7
    node.start(0)
    node.connect(c.destination)
  }],
  detune: [1, (c) => {
    const node = oscillator(c, "sine", 440)
    node.detune.value = 37
    node.connect(c.destination)
  }],
  lowpass: [1, (c) => {
    const filter = c.createBiquadFilter()
    filter.type = "lowpass"
    filter.frequency.value = 1000
    filter.Q.value = 5
    oscillator(c, "sawtooth", 220).connect(filter).connect(c.destination)
  }],
  peaking: [1, (c) => {
    const filter = c.createBiquadFilter()
    filter.type = "peaking"
    filter.frequency.value = 2500
    filter.Q.value = 2
    filter.gain.value = 7
    oscillator(c, "square", 330).connect(filter).connect(c.destination)
  }],
  highshelf: [1, (c) => {
    const filter = c.createBiquadFilter()
    filter.type = "highshelf"
    filter.frequency.value = 3000
    filter.gain.value = -9
    oscillator(c, "sawtooth", 440).connect(filter).connect(c.destination)
  }],
  compressor: [1, (c) => {
    const compressor = c.createDynamicsCompressor()
    oscillator(c, "sawtooth", 440).connect(compressor).connect(c.destination)
    return () => ({ reduction: compressor.reduction })
  }],
  stereoPanner: [2, (c) => {
    const panner = c.createStereoPanner()
    panner.pan.value = 0.37
    oscillator(c, "sine", 440).connect(panner).connect(c.destination)
  }],
  equalPower: [2, (c) => equalPower(c, oscillator(c, "sine", 440), false)],
  equalPowerSamples: [2, (c) => equalPower(c, samples(c), false)],
  cone: [2, (c) => equalPower(c, samples(c), true)],
  // Within a unit of the listener, so the distance gain is 1, at an azimuth
  // whose arccosine Windows and glibc round apart.
  equalPowerNear: [2, (c) => equalPower(c, samples(c), false, [0.3, 0, -0.35])],
  // A unit from the listener, turned about 57 degrees off the direction to it,
  // between the cone's half angles, at an angle whose arccosine Windows and
  // glibc round apart.
  coneNear: [2, (c) => equalPower(c, samples(c), true, [1, 0, 0], [-0.647440612, 1, 0])],
  frequencyRamp: [1, (c) => {
    const node = c.createOscillator()
    node.frequency.setValueAtTime(200, 0)
    node.frequency.linearRampToValueAtTime(8000, 4096 / 44100)
    node.start(0)
    node.connect(c.destination)
  }],
  detuneRamp: [1, (c) => {
    const node = oscillator(c, "sine", 440)
    node.detune.setValueAtTime(-1200, 0)
    node.detune.linearRampToValueAtTime(1200, 4096 / 44100)
    node.connect(c.destination)
  }],
  analyserSine: [1, (c) => analysed(c, oscillator(c, "sine", 1000))],
  analyserSawtooth: [1, (c) => analysed(c, oscillator(c, "sawtooth", 311.1))],
  analyserSamples: [1, (c) => analysed(c, samples(c))]
}
const renders = new Map()
function rendered(name) {
  if (!renders.has(name)) {
    renders.set(name, (async () => {
      const [channels, build] = scenes[name]
      const context = new OfflineAudioContext(channels, 4096, 44100)
      const after = build(context)
      const buffer = await context.startRendering()
      return { buffer, ...(after === undefined ? {} : after()) }
    })())
  }
  return renders.get(name)
}
// A mono 16-bit WAV file of 2,048 frames whose samples come from integer
// arithmetic alone, so only the decoder's resampling computes anything.
function wave(sampleRate) {
  const frames = 2048
  const view = new DataView(new ArrayBuffer(44 + frames * 2))
  const text = (at, value) => { for (let index = 0; index < 4; index++) view.setUint8(at + index, value.charCodeAt(index)) }
  text(0, "RIFF")
  view.setUint32(4, 36 + frames * 2, true)
  text(8, "WAVE")
  text(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  text(36, "data")
  view.setUint32(40, frames * 2, true)
  for (let index = 0; index < frames; index++) {
    view.setInt16(44 + index * 2, ((index * 1103) % 4096) * 16 - 32768 + ((index * 7919) % 97), true)
  }
  return view.buffer
}
// The third downsamples at a ratio whose kernel holds a sine that Windows and
// glibc round apart; the first two, both upsampling, read alike on both.
const decodings = {
  "22050to44100": [22050, 44100],
  "44100to48000": [44100, 48000],
  "651000to550100": [651000, 550100]
}
async function decoded(name) {
  const [fileRate, contextRate] = decodings[name]
  const buffer = await new OfflineAudioContext(1, 128, contextRate).decodeAudioData(wave(fileRate))
  return sha256(buffer.getChannelData(0))
}
// A lowpass filter's magnitude and phase at 32 frequencies, at this detune.
function biquadResponse(detune) {
  const filter = new OfflineAudioContext(1, 128, 44100).createBiquadFilter()
  filter.type = "lowpass"
  filter.frequency.value = 1000
  filter.Q.value = 5
  filter.detune.value = detune
  const frequencies = Float32Array.from({ length: 32 }, (_, index) => 20 + 700 * index)
  const response = new Float32Array(64)
  filter.getFrequencyResponse(frequencies, response.subarray(0, 32), response.subarray(32))
  return sha256(response)
}
// The samples source through a compressor at this threshold.
async function compressorRender(threshold) {
  const context = new OfflineAudioContext(1, 4096, 44100)
  const compressor = context.createDynamicsCompressor()
  compressor.threshold.value = threshold
  samples(context).connect(compressor).connect(context.destination)
  return sha256((await context.startRendering()).getChannelData(0))
}
async function readRow({ read, arguments: args, near }) {
  if (read in cssExpressions) return cssValue(cssExpressions[read](args.map(fromBits).map(cssLiteral)), near)
  if (read in numericReads) return bitsOf(numericReads[read](args.map(fromBits)))
  if (read in pathReads) return bitsOf(pathReads[read](args))
  if (read === "audioChannel") return sha256((await rendered(args[0])).buffer.getChannelData(Number(args[1])))
  if (read === "compressorReduction") return bitsOf((await rendered(args[0])).reduction)
  if (read === "analyserFrequencies") return sha256((await rendered(args[0])).frequencies)
  if (read === "decodedAudio") return decoded(args[0])
  if (read === "biquadResponse") return biquadResponse(fromBits(args[0]))
  if (read === "compressorRender") return compressorRender(fromBits(args[0]))
  throw new Error("no read " + read)
}
async function readMath(rows) {
  const values = []
  for (const row of rows) {
    try {
      values.push(await readRow(row))
    } catch (error) {
      values.push("error: " + String(error && error.message || error))
    }
  }
  return values
}`
