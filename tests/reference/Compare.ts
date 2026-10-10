// SPDX-License-Identifier: AGPL-3.0-only
import type { Reading } from "./Browsers.ts"
import type { RecordedRequest } from "./Fixture.ts"
import type { ClientHello } from "./Tls.ts"

/** A value as JSON writes it; `undefined` where one browser has no value at a path. */
type Value = unknown

/** Every path of a reading, with its value. */
export type Flat = ReadonlyMap<string, Value>

/**
 * Paths whose values are lists in no meaningful order, which compare by
 * membership: the API surface, and the distinct ClientHellos and HTTP/2
 * starts of a run's connections.
 */
const setPaths = [/^page\.[^.]+\.surface\./, /^network\.(tls\.(hellos|resumptions)|http2\.starts)$/]

/** The items of a list without repeats, by their JSON, in the order of their JSON, whatever order they came in. */
const distinct = <A>(items: ReadonlyArray<A>): ReadonlyArray<A> =>
  [...new Map(items.map((item) => [JSON.stringify(item), item])).entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, item]) => item)
const isSet = (path: string) => setPaths.some((pattern) => pattern.test(path))

const flattenInto = (into: Map<string, Value>, path: string, value: Value) => {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, inner] of Object.entries(value)) flattenInto(into, `${path}.${key}`, inner)
    return
  }
  into.set(path, value)
}

/**
 * The cache probe's requests, which a page makes twice for each size and the
 * HTTP cache answers some of: how many reach a server is what the probe reads
 * already, and their headers are a fetch's, compared at `site/fetch`.
 */
const cacheProbe = /^site\/cache\//

/** Each request's header names in order, and each header's values, under `<prefix>.<key>#<n>`. */
const flattenRequests = <A extends RecordedRequest>(
  flat: Map<string, Value>,
  prefix: string,
  requests: ReadonlyArray<A>,
  keyOf: (request: A) => string
) => {
  const seen = new Map<string, number>()
  for (const request of requests.filter((one) => !cacheProbe.test(one.target))) {
    const key = keyOf(request)
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    const path = `${prefix}.${key}#${n}`
    flat.set(`${path}.method`, request.method)
    flat.set(`${path}.names`, request.headers.map(([name]) => name))
    // Every occurrence of a repeated header, in order.
    const values = new Map<string, Array<string>>()
    for (const [name, value] of request.headers) {
      const lower = name.toLowerCase()
      values.set(lower, [...(values.get(lower) ?? []), value])
    }
    for (const [name, list] of values) flat.set(`${path}.header.${name}`, list)
  }
}

/**
 * Whether a ClientHello resumes a session an earlier connection to the
 * server began: it offers a pre-shared key, extension 41, which a browser
 * holds only once a handshake with the server has completed.
 */
const resumes = (hello: ClientHello | { readonly error: string }) =>
  "extensionTypes" in hello && hello.extensionTypes.includes(41)

/**
 * A reading's paths and values: `page.<scope>.<section>...` for what each
 * scope read, `network.tls.hellos` and `network.http2.starts` for every
 * distinct ClientHello of a full handshake and HTTP/2 start, with the first
 * in their sorted order in detail under `.first`, `network.tls.resumptions`
 * for every distinct ClientHello that resumes a session,
 * `network.tls.connections` for how many connections made each kind of
 * handshake, `requests.<target>#<n>.names` for the header names of the n-th
 * request to a target, in order, and `requests.<target>#<n>.header.<name>`
 * for each header's values, every occurrence in order; and the same under
 * `proxy.<method> <target>#<n>` for what the upstream proxy received.
 */
export const flatten = (reading: Reading): Flat => {
  const flat = new Map<string, Value>()
  const report = reading.report
  if (report !== null && typeof report === "object" && "results" in report) {
    flattenInto(flat, "page", report.results)
  } else {
    flat.set("page.error", report !== null && typeof report === "object" && "error" in report ? report.error : report)
  }
  // Every distinct ClientHello and HTTP/2 start of the run, and for a
  // readable report, the first of each in that order, which arrival does
  // not change. A ClientHello that resumes a session is compared with the
  // other browser's resumptions, not with its full handshakes. How many
  // connections made each kind of handshake is compared too, so that an
  // additional connection still differs when its ClientHello is the same.
  const full = reading.network.hellos.filter(({ hello }) => !resumes(hello))
  const resumed = reading.network.hellos.filter(({ hello }) => resumes(hello))
  const hellos = distinct(full.map(({ hello }) => hello))
  const starts = distinct(reading.network.http2.map(({ start }) => start))
  flat.set("network.tls.connections.full", full.length)
  flat.set("network.tls.connections.resumed", resumed.length)
  flat.set("network.tls.hellos", hellos)
  flat.set("network.tls.resumptions", distinct(resumed.map(({ hello }) => hello)))
  flat.set("network.http2.starts", starts)
  if (hellos[0] !== undefined) flattenInto(flat, "network.tls.first", hellos[0])
  if (starts[0] !== undefined) flattenInto(flat, "network.http2.first", starts[0])
  flattenRequests(flat, "requests", reading.requests, (request) => request.target)
  // What each fingerprinting library concluded, on a run that loads them.
  for (const [name, summary] of Object.entries(reading.detectors)) flattenInto(flat, `detectors.${name}`, summary)
  flattenRequests(flat, "proxy", reading.proxied, (request) => `${request.method} ${request.target}`)
  return flat
}

const json = (value: Value) => (value === undefined ? "undefined" : JSON.stringify(value))

/**
 * Byte accounting the same browser reports a few bytes apart on different
 * hosts, with its tolerance in bytes: IndexedDB's usage, which varied by 2
 * bytes between two hosts' regular profiles, where an off-the-record one
 * differs by tens of kilobytes. A difference within it is no difference,
 * and an allowance at such a path accepts values within it.
 */
const tolerances: ReadonlyArray<readonly [pattern: RegExp, bytes: number]> = [[
  /^page\.profile\.storage\.indexedDb$/,
  1024
]]

/** Whether two values at a path are the same, within the path's tolerance if it has one. */
const same = (path: string, a: Value, b: Value) => {
  const tolerance = tolerances.find(([pattern]) => pattern.test(path))?.[1]
  return tolerance !== undefined && typeof a === "number" && typeof b === "number"
    ? Math.abs(a - b) <= tolerance
    : json(a) === json(b)
}

/**
 * How the values at a path differ, or undefined when they are equal. Lists
 * compared by membership give the names only each side has; other values
 * are themselves.
 */
export const differ = (
  path: string,
  xrio: Value,
  reference: Value
): { readonly xrio: Value; readonly reference: Value } | undefined => {
  if (isSet(path) && Array.isArray(xrio) && Array.isArray(reference)) {
    const theirs = new Set(reference.map(json))
    const ours = new Set(xrio.map(json))
    const onlyXrio = xrio.filter((item) => !theirs.has(json(item)))
    const onlyReference = reference.filter((item) => !ours.has(json(item)))
    return onlyXrio.length === 0 && onlyReference.length === 0
      ? undefined
      : { xrio: onlyXrio, reference: onlyReference }
  }
  return same(path, xrio, reference) ? undefined : { xrio, reference }
}

/** What the other references say about a difference from the headful regular profile. */
type Label =
  /** Xrio Browser shows what headless Chrome does, not headful. */
  | "headless tell"
  /** Xrio Browser shows what an off-the-record context does, not the regular profile. */
  | "incognito tell"
  /** The references agree with each other, and Xrio Browser differs from them. */
  | "Xrio's own"
  /** Neither of those. */
  | "mixed"

/** Why a difference is allowed, in one closed category. */
type Category =
  /** Xrio Browser differs on purpose, such as a correction of a headless value. */
  | "intended"
  /** A known tell, waiting for the plan task that fixes it. */
  | "tell"
  /** The reference's own: its control or its build, not anything of Xrio Browser's. */
  | "reference"

/**
 * A difference the harness accepts, at one exact path: one allowance for
 * several paths would stay in use while one of them stopped differing, as a
 * page that regressed to the reference's value would. Its values are both
 * sides' exact values after normalization, as `differ` gives them: never a
 * wildcard, which would also pass a later, unrelated value at the path.
 */
export interface Allowed {
  readonly path: string
  readonly xrio: Value
  readonly reference: Value
  readonly category: Category
  readonly reason: string
}

/**
 * A known difference that a run shows only sometimes, which an exact
 * allowance cannot hold: it would go stale in every run without it. It is
 * accepted whole or not at all. `explains` is given Xrio Browser's paths and
 * the reference's, and returns the paths of the difference when the
 * reference shows exactly the known behavior, or undefined. A run without it
 * leaves it unused, and is not stale for that; every other difference stays
 * as strict as before. Each one is temporary, until the task that fixes it.
 */
export interface Intermittent {
  readonly name: string
  readonly category: Category
  readonly reason: string
  readonly explains: (xrio: Flat, reference: Flat) => ReadonlyArray<string> | undefined
}

/** A difference the comparison found, with its label and the allowance that accepts it, if any. */
interface Difference {
  readonly path: string
  readonly xrio: Value
  readonly reference: Value
  readonly label: Label
  readonly allowed: Allowed | undefined
}

/** The comparison of Xrio Browser with the references. */
export interface Comparison {
  readonly differences: ReadonlyArray<Difference>
  /** Allowed differences that no path differs by any more. */
  readonly stale: ReadonlyArray<Allowed>
  /** The intermittent differences this run showed, by name, each allowed as its entry says. */
  readonly intermittent: ReadonlyArray<string>
  /** Paths compared. */
  readonly compared: number
  /** Probes that read nothing in Xrio Browser and its reference alike, which this host did not exercise. */
  readonly uncovered: ReadonlyArray<string>
}

/**
 * The browsers the comparison reads: Xrio Browser, the reference it compares
 * with, and the references that label differences, where a pass runs them.
 */
export interface Readings {
  readonly xrio: Reading
  /** The reference, headful, in its regular profile: what a person's Chrome shows. */
  readonly headful: Reading
  /** The reference, headless, in its regular profile, which labels headless tells. */
  readonly headless?: Reading
  /** The reference, headful, off the record, which labels incognito tells. */
  readonly offTheRecord?: Reading
  /**
   * The reference, headless, in its regular profile, without Chrome for
   * Testing's information bar: the one for values the harness itself would
   * decide in a headful window.
   */
  readonly withoutInfobar: Reading
}

/**
 * Paths compared with the headless reference without the information bar
 * rather than the headful one, since in a headful window the harness's host
 * decides them, not Chrome:
 * - The window and viewport, as pages read them and as client hints send
 *   them. Under Xvfb, which has no window manager, the headful window is
 *   neither maximized nor placed as on a desktop, and Chrome for Testing's
 *   information bar takes content height.
 * - WebGL. On a host without a GPU, headful Chrome turns WebGL off, while
 *   headless Chrome renders it with SwiftShader. A person's Chrome has a
 *   GPU, which a Persona presents and its own tests check; here, Xrio
 *   Browser's WebGL must be Chrome's.
 */
const hostPaths = [
  /^page\.[^.]+\.geometry\.window\./,
  /^(requests|proxy)\..+\.header\.(sec-ch-viewport-width|sec-ch-viewport-height|viewport-width|sec-ch-width|width)$/,
  /^page\.[^.]+\.values\.graphics\.webgl2?($|\.)/,
  /^page\.[^.]+\.values\.render\.webgl$/,
  // The fingerprinting libraries' flags that read the host's GPU and window.
  /^detectors\.creepjs\.likeHeadless\.(hasSwiftShader|hasVvpScreenRes)$/,
  /^detectors\.creepjs\.stealth\.hasBadWebGL$/,
  /^detectors\.fpscanner\.checks\.hasSwiftshaderRenderer$/
]

/**
 * Paths compared with the headless reference without the information bar
 * too, since a headful window asks a person, whom the harness lacks, and
 * waits: what getUserMedia answers, on a host with a camera or a microphone,
 * and what a notification permission request and a push subscription answer. Off the record, Chrome asks too, or
 * answers at once, so the off-the-record reference still labels them.
 */
const promptPaths = [
  /^page\.[^.]+\.values\.userMedia\./,
  /^page\.profile\.push$/,
  /^page\.profile\.notification\./,
  // A library's flag that reads the notification permission, which a headful window would ask a person for.
  /^detectors\.creepjs\.likeHeadless\.notificationIsDenied$/
]
const asksPerson = (path: string) => promptPaths.some((pattern) => pattern.test(path))
const decidedByHarness = (path: string) => asksPerson(path) || hostPaths.some((pattern) => pattern.test(path))

/**
 * Probes a host may give nothing to read, as null or an empty list: WebGPU
 * without the API or an adapter, WebGL and its rendering without a GPU, media devices
 * without any, and voices without a speech service. Where Xrio Browser and
 * its reference both read nothing, their values still compare, since what is
 * available is a value too, but the probe is listed as uncovered.
 */
const hostProbes = [
  /^page\.[^.]+\.values\.graphics\.webgpu(\.adapters\.[^.]+)?$/,
  /^page\.[^.]+\.values\.graphics\.webgl2?$/,
  /^page\.[^.]+\.values\.render\.webgl$/,
  // Only windows list devices.
  /^page\.(main|sameSiteFrame|crossSiteFrame)\.values\.media\.devices$/,
  /^page\.[^.]+\.values\.sound\.voices$/
]
const readNothing = (value: Value) => value === null || (Array.isArray(value) && value.length === 0)

/**
 * Compares Xrio Browser with the headful reference at every path either has,
 * or with the headless reference without the information bar where the
 * harness would decide the headful value, or with a value expected of it
 * where one is given; labels each difference by the other references, and
 * matches it against the allowed differences.
 */
export const compare = (
  readings: Readings,
  allowedList: ReadonlyArray<Allowed>,
  /** The paths this comparison covers, all by default; allowances outside them are not its to check. */
  covers: (path: string) => boolean = () => true,
  /**
   * Values Xrio Browser must show at some paths whatever the reference
   * shows, such as Google Chrome's brands, which Chrome for Testing lacks.
   */
  expected: ReadonlyMap<string, Value> = new Map(),
  /** Known differences a run may or may not show, which this comparison accepts when it does. */
  intermittent: ReadonlyArray<Intermittent> = []
): Comparison => {
  const xrio = flatten(readings.xrio)
  const headful = flatten(readings.headful)
  const headless = readings.headless === undefined ? undefined : flatten(readings.headless)
  const offTheRecord = readings.offTheRecord === undefined ? undefined : flatten(readings.offTheRecord)
  const withoutInfobar = flatten(readings.withoutInfobar)
  const paths = [...new Set([...xrio.keys(), ...headful.keys(), ...withoutInfobar.keys(), ...expected.keys()])]
    .filter(covers).toSorted()
  const ownList = allowedList.filter((entry) => covers(entry.path))
  const used = new Set<Allowed>()
  // Compared with the headful reference, as every network path is.
  const shown = intermittent.flatMap((entry) => {
    const explained = entry.explains(xrio, headful)
    return explained === undefined ? [] : [{ entry, explained: new Set(explained) }]
  })
  const seen = new Set<string>()
  const differences: Array<Difference> = []
  const uncovered: Array<string> = []
  for (const path of paths) {
    if (expected.has(path)) {
      const found = differ(path, xrio.get(path), expected.get(path))
      if (found !== undefined) differences.push({ path, ...found, label: "Xrio's own", allowed: undefined })
      continue
    }
    const reference = decidedByHarness(path) ? withoutInfobar : headful
    if (
      hostProbes.some((pattern) => pattern.test(path)) && readNothing(xrio.get(path)) &&
      readNothing(reference.get(path))
    ) uncovered.push(path)
    const found = differ(path, xrio.get(path), reference.get(path))
    if (found === undefined) continue
    // A reference a pass did not run labels nothing, and agrees.
    const sameAs = (other: Flat | undefined) =>
      other !== undefined && differ(path, xrio.get(path), other.get(path)) === undefined
    const agrees = (other: Flat | undefined) =>
      other === undefined || differ(path, reference.get(path), other.get(path)) === undefined
    // Where the harness would decide the headful value, the headless
    // reference is the one compared with, and only off the record labels a
    // prompt, which the harness's host does not decide.
    const label: Label = decidedByHarness(path)
      ? asksPerson(path) && sameAs(offTheRecord) && !agrees(offTheRecord) ? "incognito tell" : "Xrio's own"
      : sameAs(headless) && !agrees(headless)
      ? "headless tell"
      : sameAs(offTheRecord) && !agrees(offTheRecord)
      ? "incognito tell"
      : agrees(headless) && agrees(offTheRecord)
      ? "Xrio's own"
      : "mixed"
    const exact = ownList.find((entry) =>
      entry.path === path && same(path, entry.xrio, found.xrio) && same(path, entry.reference, found.reference)
    )
    if (exact !== undefined) used.add(exact)
    const known = exact === undefined ? shown.find(({ explained }) => explained.has(path))?.entry : undefined
    if (known !== undefined) seen.add(known.name)
    const allowed = exact ??
      (known === undefined ? undefined : { path, ...found, category: known.category, reason: known.reason })
    differences.push({ path, ...found, label, allowed })
  }
  return {
    differences,
    stale: ownList.filter((entry) => !used.has(entry)),
    intermittent: [...seen],
    compared: paths.length,
    uncovered
  }
}

/** Whether the comparison passes: every difference allowed, and no allowance stale. */
export const passes = (comparison: Comparison) =>
  comparison.differences.every((difference) => difference.allowed !== undefined) && comparison.stale.length === 0
