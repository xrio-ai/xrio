// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import type { Reading } from "./Browsers.ts"
import { busyHostResumption } from "./captured/BusyHostResumption.ts"
import { proxySourceResumption as captured } from "./captured/ProxySourceResumption.ts"
import { type Allowed, compare, differ, flatten, passes, type Readings } from "./Compare.ts"
import type { ClientHello } from "./Tls.ts"

const noNetwork = { hellos: [], http2: [], abandoned: [] }

const reading = (main: object, requests: Reading["requests"] = []): Reading => ({
  version: "156.0.8078.80",
  report: { results: { main } },
  requests,
  network: noNetwork,
  proxied: [],
  elsewhere: [],
  detectors: {}
})

describe("flatten", () => {
  it("gives each value its path, and each request its header names in order and its values", () => {
    const flat = flatten(reading({ identity: { languages: ["en-US"], webdriver: false } }, [
      { method: "GET", target: "site/", headers: [["Host", "site"], ["Accept", "*/*"]], from: "browser" },
      { method: "GET", target: "site/", headers: [["Host", "site"]], from: "browser" }
    ]))
    assert.deepStrictEqual(flat.get("page.main.identity.languages"), ["en-US"])
    assert.strictEqual(flat.get("page.main.identity.webdriver"), false)
    assert.deepStrictEqual(flat.get("requests.site/#1.names"), ["Host", "Accept"])
    assert.deepStrictEqual(flat.get("requests.site/#1.header.accept"), ["*/*"])
    assert.deepStrictEqual(flat.get("requests.site/#2.names"), ["Host"])
  })

  it("keeps every occurrence of a repeated header, in order", () => {
    const flat = flatten(
      reading({}, [{ method: "GET", target: "site/", headers: [["A", "1"], ["a", "2"]], from: "browser" }])
    )
    assert.deepStrictEqual(flat.get("requests.site/#1.header.a"), ["1", "2"])
  })

  it("keeps a page's error, rather than comparing nothing", () => {
    assert.strictEqual(
      flatten({
        version: "156.0.8078.80",
        report: { error: "boom" },
        requests: [],
        network: noNetwork,
        proxied: [],
        elsewhere: [],
        detectors: {}
      }).get(
        "page.error"
      ),
      "boom"
    )
  })
})

// A reading whose connections sent these ClientHellos, told apart by their text alone.
const withHellos = (hellos: ReadonlyArray<string>): Reading => ({
  version: "156.0.8078.80",
  report: { results: { main: {} } },
  requests: [],
  network: {
    hellos: hellos.map((text) => ({
      hello: { error: text },
      from: "browser",
      evidence: { records: "", extensionOrder: [] }
    })),
    http2: [],
    abandoned: []
  },
  proxied: [],
  elsewhere: [],
  detectors: {}
})
const helloSet = (hellos: ReadonlyArray<string>) => flatten(withHellos(hellos)).get("network.tls.hellos")

// A reading whose connections sent these HTTP/2 starts, told apart by their text alone.
const withStarts = (starts: ReadonlyArray<string>): Reading => ({
  ...withHellos([]),
  network: { hellos: [], http2: starts.map((text) => ({ start: { error: text }, from: "browser" })), abandoned: [] }
})

describe("network", () => {
  it("compares every distinct ClientHello of a run, not only the first", () => {
    assert.isUndefined(differ("network.tls.hellos", helloSet(["A", "B", "A"]), helloSet(["B", "A"])))
    assert.deepStrictEqual(differ("network.tls.hellos", helloSet(["A", "B"]), helloSet(["A", "C"])), {
      xrio: [{ error: "B" }],
      reference: [{ error: "C" }]
    })
  })

  it("details the same first ClientHello whatever order the connections came in", () => {
    assert.deepStrictEqual([...flatten(withHellos(["A", "B"])).entries()], [
      ...flatten(withHellos(["B", "A"])).entries()
    ])
  })

  it("compares every distinct HTTP/2 start whatever order the connections came in", () => {
    assert.deepStrictEqual([...flatten(withStarts(["A", "B"])).entries()], [
      ...flatten(withStarts(["B", "A"])).entries()
    ])
    const starts = (texts: ReadonlyArray<string>) => flatten(withStarts(texts)).get("network.http2.starts")
    assert.isDefined(differ("network.http2.starts", starts(["A", "B"]), starts(["A", "C"])))
  })
})

const capturedReading = (name: keyof typeof captured): Reading => ({ ...reading({}), ...captured[name] })
const capturedReadings = {
  xrio: capturedReading("xrio"),
  headful: capturedReading("headful"),
  withoutInfobar: capturedReading("withoutInfobar")
}
const networkPaths = (path: string) => !path.startsWith("page.")
const differencesIn = (readings: Readings) => compare(readings, [], networkPaths).differences.map(({ path }) => path)
const withNetwork = (base: Reading, change: (network: Reading["network"]) => Reading["network"]): Reading => ({
  ...base,
  network: change(base.network)
})
/** `base` with each resumption's ClientHello changed by `change`. */
const withResumptions = (base: Reading, change: (hello: ClientHello) => ClientHello): Reading =>
  withNetwork(base, (network) => ({
    ...network,
    hellos: network.hellos.map((connection) =>
      "extensionTypes" in connection.hello && connection.hello.extensionTypes.includes(41)
        ? { ...connection, hello: change(connection.hello) }
        : connection
    )
  }))

describe("a run whose reference resumed a session on an additional connection", () => {
  it("compares the full handshakes with each other, and the additional connection is still a difference", () => {
    const comparison = compare(capturedReadings, [], networkPaths)
    assert.deepStrictEqual(
      comparison.differences.map(({ path, xrio, reference }) =>
        path.startsWith("proxy.") ? path : [path, xrio, reference]
      ),
      [
        ["network.tls.connections", 1, 2],
        "proxy.CONNECT tls-site#2.header.host",
        "proxy.CONNECT tls-site#2.header.proxy-connection",
        "proxy.CONNECT tls-site#2.header.user-agent",
        "proxy.CONNECT tls-site#2.method",
        "proxy.CONNECT tls-site#2.names"
      ]
    )
    assert.isFalse(passes(comparison))
  })

  it("still finds a full handshake's ClientHello that differs", () => {
    const xrio = withNetwork(capturedReadings.xrio, (network) => ({
      ...network,
      hellos: network.hellos.map((connection) => ({
        ...connection,
        hello: { ...connection.hello, cipherSuites: ["GREASE", 4865] }
      }))
    }))
    assert.includeMembers(differencesIn({ ...capturedReadings, xrio }), [
      "network.tls.first.cipherSuites",
      "network.tls.hellos"
    ])
  })

  it("still finds an additional full handshake with the same ClientHello", () => {
    const xrio = withNetwork(capturedReadings.xrio, (network) => ({
      ...network,
      hellos: [...network.hellos, ...network.hellos]
    }))
    const headful = capturedReadings.xrio
    assert.deepStrictEqual(differencesIn({ ...capturedReadings, xrio, headful }), ["network.tls.connections"])
  })
})

describe("a run whose second connection resumed in Xrio Browser and made a full handshake in the reference", () => {
  const busy = {
    xrio: { ...reading({}), ...busyHostResumption.xrio },
    headful: { ...reading({}), ...busyHostResumption.headful }
  }

  it("compares the same connections alike, either way round", () => {
    assert.deepStrictEqual(differencesIn({ ...busy, withoutInfobar: busy.headful }), [])
    assert.deepStrictEqual(
      differencesIn({ xrio: busy.headful, headful: busy.xrio, withoutInfobar: busy.xrio }),
      []
    )
  })

  it("still finds a resumption whose ClientHello differs but for its key", () => {
    const xrio = withResumptions(busy.xrio, (hello) => ({ ...hello, legacyVersion: 0x0301 }))
    assert.includeMembers(differencesIn({ ...busy, xrio, withoutInfobar: busy.headful }), ["network.tls.hellos"])
  })

  it("still finds a pre-shared key whose shape differs, where both resumed", () => {
    const xrio = withResumptions(busy.xrio, (hello) => ({
      ...hello,
      extensions: { ...hello.extensions, "41": { identities: [208], binders: [32] } }
    }))
    assert.deepStrictEqual(differencesIn({ xrio, headful: busy.xrio, withoutInfobar: busy.xrio }), [
      "network.tls.preSharedKeys"
    ])
  })
})

describe("differ", () => {
  it("compares the API surface by membership, giving what only each side has", () => {
    assert.isUndefined(differ("page.main.surface.global", ["a", "b"], ["b", "a"]))
    assert.deepStrictEqual(differ("page.main.surface.global", ["a", "c"], ["a", "b"]), {
      xrio: ["c"],
      reference: ["b"]
    })
  })

  it("leaves the cache probe's requests out, whose number the probe reads already", () => {
    const flat = flatten(reading({}, [
      { method: "GET", target: "site/cache/8", headers: [["Host", "site"]], from: "browser" },
      { method: "GET", target: "site/fetch", headers: [["Host", "site"]], from: "browser" }
    ]))
    assert.deepStrictEqual([...flat.keys()].filter((path) => path.startsWith("requests.")), [
      "requests.site/fetch#1.method",
      "requests.site/fetch#1.names",
      "requests.site/fetch#1.header.host"
    ])
  })

  it("compares other lists in order, and a value one side lacks", () => {
    assert.deepStrictEqual(differ("page.main.identity.languages", ["en", "de"], ["de", "en"]), {
      xrio: ["en", "de"],
      reference: ["de", "en"]
    })
    assert.deepStrictEqual(differ("requests.site/favicon.ico#1.method", undefined, "GET"), {
      xrio: undefined,
      reference: "GET"
    })
  })
})

const readings = (xrio: object, headful: object, headless: object, offTheRecord: object) => ({
  xrio: reading({ identity: xrio }),
  headful: reading({ identity: headful }),
  headless: reading({ identity: headless }),
  offTheRecord: reading({ identity: offTheRecord }),
  withoutInfobar: reading({ identity: headful })
})

const window = (innerHeight: number) => ({ geometry: { window: { innerHeight } } })

const adapters = (adapter: unknown) => ({ graphics: { webgpu: { adapters: { default: adapter } } } })

const pushing = (push: string): Reading => ({ ...reading({}), report: { results: { profile: { push } } } })

const using = (indexedDb: number): Reading => ({
  ...reading({}),
  report: { results: { profile: { storage: { cacheStorage: 5_243_392, indexedDb } } } }
})

const asking = (when: string): Reading => ({
  ...reading({}),
  report: { results: { profile: { notification: { answer: "denied", when } } } }
})

const answered = (audio: string) => ({ userMedia: { audio, video: "NotFoundError" } })

// A reading with `webdriver` in a page and in a frame.
const scopes = (main: boolean, frame: boolean): Reading => ({
  version: "156.0.8078.80",
  report: { results: { main: { identity: { webdriver: main } }, frame: { identity: { webdriver: frame } } } },
  requests: [],
  network: noNetwork,
  proxied: [],
  elsewhere: [],
  detectors: {}
})

/** A reading of `version` whose page and request show the version `shown`. */
const atVersion = (version: string, shown: string, main: object = {}): Reading => ({
  ...reading(
    { ...main, identity: { uaFullVersion: shown, fullVersionList: [{ brand: "Chromium", version: shown }] } },
    [{
      method: "GET",
      target: "site/",
      headers: [["Sec-CH-UA-Full-Version-List", `"Chromium";v="${shown}"`]],
      from: "browser"
    }]
  ),
  version
})

/** `xrio` compared with `reference` as each of the references. */
const againstEach = (xrio: Reading, reference: Reading) =>
  compare({ xrio, headful: reference, headless: reference, offTheRecord: reference, withoutInfobar: reference }, [])

describe("compare", () => {
  const base = { webdriver: false, languages: ["en-US"] }

  it("reads a reference of another version at Xrio Browser's version, and nothing else of it", () => {
    assert.isTrue(passes(againstEach(atVersion("1.2.3.5", "1.2.3.5"), atVersion("1.2.3.4", "1.2.3.4"))))
    // Xrio Browser showing the reference's number in place of its own still differs, as does anything else.
    assert.deepStrictEqual(
      againstEach(atVersion("1.2.3.5", "1.2.3.4"), atVersion("1.2.3.4", "1.2.3.4")).differences.map((difference) =>
        difference.path
      ),
      [
        "page.main.identity.fullVersionList",
        "page.main.identity.uaFullVersion",
        "requests.site/#1.header.sec-ch-ua-full-version-list"
      ]
    )
    assert.deepStrictEqual(
      againstEach(atVersion("1.2.3.5", "1.2.3.5", base), atVersion("1.2.3.4", "1.2.3.4", { ...base, webdriver: true }))
        .differences.map((difference) => difference.path),
      ["page.main.webdriver"]
    )
  })

  it("passes when every path is equal", () => {
    const comparison = compare(readings(base, base, base, base), [])
    assert.isTrue(passes(comparison))
    // Two page paths, the TLS connections' count, their ClientHellos and pre-shared keys, and the HTTP/2 starts.
    assert.strictEqual(comparison.compared, 6)
  })

  it("labels a difference by the other references", () => {
    const headlessTell = compare(readings({ ...base, webdriver: true }, base, { ...base, webdriver: true }, base), [])
    assert.strictEqual(headlessTell.differences[0]?.label, "headless tell")
    const incognitoTell = compare(
      readings({ ...base, languages: ["en"] }, base, base, { ...base, languages: ["en"] }),
      []
    )
    assert.strictEqual(incognitoTell.differences[0]?.label, "incognito tell")
    const own = compare(readings({ ...base, languages: ["de"] }, base, base, base), [])
    assert.strictEqual(own.differences[0]?.label, "Xrio's own")
    assert.isFalse(passes(own))
  })

  it("compares geometry with the headless reference without the information bar", () => {
    const comparison = compare({
      xrio: reading(window(993)),
      headful: reading(window(936)),
      headless: reading(window(937)),
      offTheRecord: reading(window(936)),
      withoutInfobar: reading(window(993))
    }, [])
    assert.isTrue(passes(comparison))
    const differs = compare({
      xrio: reading(window(993)),
      headful: reading(window(993)),
      headless: reading(window(993)),
      offTheRecord: reading(window(993)),
      withoutInfobar: reading(window(937))
    }, [])
    assert.deepStrictEqual(differs.differences.map((difference) => difference.label), ["Xrio's own"])
  })

  it("compares WebGL with the headless reference without the information bar, as a headful window without a GPU has none", () => {
    const swiftShader = {
      graphics: { webgl: { unmaskedRenderer: "SwiftShader" }, webgl2: null },
      render: { webgl: "1a" }
    }
    const none = { graphics: { webgl: null, webgl2: null }, render: { webgl: null } }
    const comparison = compare({
      xrio: reading({ values: swiftShader }),
      headful: reading({ values: none }),
      headless: reading({ values: swiftShader }),
      offTheRecord: reading({ values: none }),
      withoutInfobar: reading({ values: swiftShader })
    }, [])
    assert.isTrue(passes(comparison))
    const differs = compare({
      xrio: reading({ values: swiftShader }),
      headful: reading({ values: none }),
      withoutInfobar: reading({ values: { ...swiftShader, render: { webgl: "2b" } } })
    }, [])
    assert.deepStrictEqual(differs.differences.map((difference) => difference.path), ["page.main.values.render.webgl"])
  })

  it("compares what getUserMedia answers with the headless reference, as a headful window waits for a person", () => {
    const comparison = compare({
      xrio: reading({ values: answered("NotAllowedError") }),
      headful: reading({ values: answered("pending") }),
      withoutInfobar: reading({ values: answered("NotAllowedError") })
    }, [])
    assert.isTrue(passes(comparison))
    const differs = compare({
      xrio: reading({ values: answered("NotAllowedError") }),
      headful: reading({ values: answered("NotAllowedError") }),
      withoutInfobar: reading({ values: answered("pending") })
    }, [])
    assert.deepStrictEqual(differs.differences.map((difference) => difference.path), [
      "page.main.values.userMedia.audio"
    ])
  })

  it("compares a push subscription with the headless reference, labelling it an incognito tell where it is one", () => {
    const comparison = compare({
      xrio: pushing("AbortError"),
      headful: pushing("pending"),
      headless: pushing("NotAllowedError"),
      offTheRecord: pushing("AbortError"),
      withoutInfobar: pushing("NotAllowedError")
    }, [])
    assert.deepStrictEqual(comparison.differences.map(({ label, path, reference }) => ({ label, path, reference })), [
      { label: "incognito tell", path: "page.profile.push", reference: "NotAllowedError" }
    ])
  })

  it("compares IndexedDB's usage within its tolerance, and matches an allowance within it too", () => {
    const near = compare({ xrio: using(5_252_913), headful: using(5_252_911), withoutInfobar: using(5_252_911) }, [])
    assert.isTrue(passes(near))
    const entry: Allowed = {
      path: "page.profile.storage.indexedDb",
      xrio: 5_328_896,
      reference: 5_252_913,
      category: "tell",
      reason: "test"
    }
    const far = compare({ xrio: using(5_328_896), headful: using(5_252_911), withoutInfobar: using(5_252_911) }, [
      entry
    ])
    assert.deepStrictEqual(far.differences.map((difference) => difference.allowed), [entry])
    assert.isTrue(passes(far))
    // Cache Storage has no tolerance.
    assert.deepStrictEqual(differ("page.profile.storage.cacheStorage", 5_242_974, 5_243_392), {
      xrio: 5_242_974,
      reference: 5_243_392
    })
  })

  it("compares how deeply a scope nests within 8 levels, and no other number of a scope", () => {
    assert.isUndefined(differ("page.main.values.limits.array", 897, 889))
    assert.isUndefined(differ("page.main.values.limits.structuredClone", 4_153, 4_158))
    assert.isUndefined(differ("page.dedicatedWorker.values.limits.structuredClone", 2_118, 2_126))
    assert.deepStrictEqual(differ("page.main.values.limits.array", 3_266, 897), { xrio: 3_266, reference: 897 })
    assert.deepStrictEqual(differ("page.main.values.limits.unary", 2_144, 2_135), { xrio: 2_144, reference: 2_135 })
    assert.deepStrictEqual(differ("page.main.values.limitsArray", 898, 897), { xrio: 898, reference: 897 })
  })

  it("compares when a notification request is answered with the headless reference, as a headful window asks", () => {
    const comparison = compare({
      xrio: asking("after a delay"),
      headful: asking("pending"),
      headless: asking("at once"),
      offTheRecord: asking("after a delay"),
      withoutInfobar: asking("at once")
    }, [])
    assert.deepStrictEqual(comparison.differences.map(({ label, path, reference }) => ({ label, path, reference })), [
      { label: "incognito tell", path: "page.profile.notification.when", reference: "at once" }
    ])
  })

  it("lists a probe that reads nothing in Xrio Browser and its reference alike as uncovered, and still compares it", () => {
    const nothing = compare({
      xrio: reading({ values: adapters(null) }),
      headful: reading({ values: adapters(null) }),
      withoutInfobar: reading({ values: adapters(null) })
    }, [])
    assert.deepStrictEqual(nothing.uncovered, ["page.main.values.graphics.webgpu.adapters.default"])
    assert.isTrue(passes(nothing))
    const one = compare({
      xrio: reading({ values: adapters({ features: ["f16"] }) }),
      headful: reading({ values: adapters(null) }),
      withoutInfobar: reading({ values: adapters(null) })
    }, [])
    assert.deepStrictEqual(one.uncovered, [])
    assert.isFalse(passes(one))
    const withoutApi = { graphics: { webgpu: null } }
    const absent = compare({
      xrio: reading({ values: withoutApi }),
      headful: reading({ values: withoutApi }),
      withoutInfobar: reading({ values: withoutApi })
    }, [])
    assert.deepStrictEqual(absent.uncovered, ["page.main.values.graphics.webgpu"])
  })

  it("compares a pass that runs no labelling references, labelling its differences as Xrio's own", () => {
    const comparison = compare({
      xrio: reading({ identity: { ...base, languages: ["de"] } }),
      headful: reading({ identity: base }),
      withoutInfobar: reading({ identity: base })
    }, [])
    assert.deepStrictEqual(comparison.differences.map((difference) => difference.label), ["Xrio's own"])
  })

  it("accepts a difference only with both of its exact values, and fails an allowance nothing matches", () => {
    const entry: Allowed = {
      path: "page.main.identity.languages",
      xrio: ["de"],
      reference: ["en-US"],
      category: "intended",
      reason: "test"
    }
    assert.isTrue(passes(compare(readings({ ...base, languages: ["de"] }, base, base, base), [entry])))
    // Another value at the same path is not the reviewed difference.
    const other = compare(readings({ ...base, languages: ["fr"] }, base, base, base), [entry])
    assert.isUndefined(other.differences[0]?.allowed)
    assert.isFalse(passes(other))
    // Once Xrio Browser agrees, the allowance is stale.
    const stale = compare(readings(base, base, base, base), [entry])
    assert.deepStrictEqual(stale.stale, [entry])
    assert.isFalse(passes(stale))
  })

  it("fails when one of several scopes with the same allowed difference regresses to the reference's value", () => {
    const allowances = ["main", "frame"].map((scope): Allowed => ({
      path: `page.${scope}.identity.webdriver`,
      xrio: false,
      reference: true,
      category: "reference",
      reason: "test"
    }))
    const reference = scopes(true, true)
    const run = (xrio: Reading) =>
      compare(
        { xrio, headful: reference, headless: reference, offTheRecord: reference, withoutInfobar: reference },
        allowances
      )
    assert.isTrue(passes(run(scopes(false, false))))
    const regressed = run(scopes(true, false))
    assert.isFalse(passes(regressed))
    assert.deepStrictEqual(regressed.stale.map((entry) => entry.path), ["page.main.identity.webdriver"])
  })
})
