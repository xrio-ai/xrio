// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { intermittent } from "./Allowed.ts"
import type { Reading } from "./Browsers.ts"
import { proxySourceResumption as captured } from "./captured/ProxySourceResumption.ts"
import { type Allowed, compare, differ, flatten, passes, type Readings } from "./Compare.ts"
import { type ClientHello, parseClientHello } from "./Tls.ts"

const noNetwork = { hellos: [], http2: [], abandoned: [] }

const reading = (main: object, requests: Reading["requests"] = []): Reading => ({
  version: "154.0.8037.97",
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
        version: "154.0.8037.97",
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
  version: "154.0.8037.97",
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

describe("a run whose reference resumed a session on an additional connection", () => {
  it("compares the full handshakes with each other, and the additional connection is still a difference", () => {
    const comparison = compare(capturedReadings, [], networkPaths)
    assert.deepStrictEqual(
      comparison.differences.map(({ path, xrio, reference }) =>
        path.startsWith("proxy.") || path === "network.tls.resumptions" ? path : [path, xrio, reference]
      ),
      [
        ["network.tls.connections.resumed", 0, 1],
        "network.tls.resumptions",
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
    assert.deepStrictEqual(differencesIn({ ...capturedReadings, xrio, headful }), ["network.tls.connections.full"])
  })

  it("still finds a resumption that differs from the reference's", () => {
    const xrio = withNetwork(capturedReadings.headful, (network) => ({
      ...network,
      hellos: network.hellos.map((connection) =>
        "extensionTypes" in connection.hello && connection.hello.extensionTypes.includes(41)
          ? { ...connection, hello: { ...connection.hello, legacyVersion: 0x0301 } }
          : connection
      )
    }))
    assert.deepStrictEqual(differencesIn({ ...capturedReadings, xrio, headful: capturedReadings.headful }), [
      "network.tls.resumptions"
    ])
  })
})

// A captured reading with its ClientHellos parsed again from their raw records, as the harness parses them now.
const parseAgain = (base: Reading) =>
  Effect.map(
    Effect.forEach(base.network.hellos, (connection) =>
      Effect.map(
        parseClientHello(Buffer.from(connection.evidence.records, "hex")),
        ({ hello }) => ({ ...connection, hello })
      )),
    (hellos): Reading => ({ ...base, network: { ...base.network, hellos } })
  )
const parsedAgain = Effect.gen(function*() {
  return {
    xrio: yield* parseAgain(capturedReadings.xrio),
    headful: yield* parseAgain(capturedReadings.headful),
    withoutInfobar: yield* parseAgain(capturedReadings.withoutInfobar)
  }
})
const isResumption = (hello: ClientHello | { readonly error: string }) =>
  "extensionTypes" in hello && hello.extensionTypes.includes(41)
const changeHellos = (
  base: Reading,
  change: (hello: ClientHello, resumption: boolean) => ClientHello | { readonly error: string }
): Reading =>
  withNetwork(base, (network) => ({
    ...network,
    hellos: network.hellos.map((connection) =>
      "extensionTypes" in connection.hello
        ? { ...connection, hello: change(connection.hello, isResumption(connection.hello)) }
        : connection
    )
  }))
const tunnels = (base: Reading) => base.proxied.filter(({ target }) => target === "tls-site")
const withProxied = (base: Reading, proxied: Reading["proxied"]): Reading => ({ ...base, proxied })
const preconnect = intermittent.map(({ name }) => name)
const withIntermittent = (readings: Readings) => compare(readings, [], networkPaths, undefined, intermittent)

describe("the reference's preconnect, allowed while intermittent", () => {
  it.effect("accepts the captured run's additional resumed connection and its tunnel, and reports it", () =>
    Effect.gen(function*() {
      const readings = yield* parsedAgain
      const comparison = withIntermittent(readings)
      assert.deepStrictEqual(comparison.differences.map(({ path }) => path), [
        "network.tls.connections.resumed",
        "network.tls.resumptions",
        "proxy.CONNECT tls-site#2.header.host",
        "proxy.CONNECT tls-site#2.header.proxy-connection",
        "proxy.CONNECT tls-site#2.header.user-agent",
        "proxy.CONNECT tls-site#2.method",
        "proxy.CONNECT tls-site#2.names"
      ])
      assert.isTrue(comparison.differences.every(({ allowed }) => allowed?.category === "tell"))
      assert.deepStrictEqual(comparison.intermittent, preconnect)
      assert.isTrue(passes(comparison))
      // Without it, the same run fails.
      assert.isFalse(passes(compare(readings, [], networkPaths)))
    }))

  it.effect("is not stale in a run without it, where exact allowances still are", () =>
    Effect.gen(function*() {
      const { xrio, withoutInfobar } = yield* parsedAgain
      const clean = withIntermittent({ xrio, headful: xrio, withoutInfobar })
      assert.isTrue(passes(clean))
      assert.deepStrictEqual(clean.intermittent, [])
      const unused: Allowed = { path: "network.tls.hellos", xrio: [], reference: [], category: "tell", reason: "test" }
      const stale = compare({ xrio, headful: xrio, withoutInfobar }, [unused], networkPaths, undefined, intermittent)
      assert.deepStrictEqual(stale.stale, [unused])
      assert.isFalse(passes(stale))
    }))

  it.effect("still fails on behavior other than the documented one", () =>
    Effect.gen(function*() {
      const { headful, withoutInfobar, xrio } = yield* parsedAgain
      const [resumed] = headful.network.hellos.filter(({ hello }) => isResumption(hello))
      const [, secondTunnel] = tunnels(headful)
      assert.isDefined(resumed)
      assert.isDefined(secondTunnel)
      const others = headful.proxied.filter((request) => request !== secondTunnel)
      const variants: Record<string, Readings> = {
        "two resumed connections": {
          xrio,
          withoutInfobar,
          headful: withProxied(
            withNetwork(headful, (network) => ({ ...network, hellos: [...network.hellos, resumed] })),
            [...headful.proxied, secondTunnel]
          )
        },
        "a resumption that differs from the full handshake in more than its pre-shared key": {
          xrio,
          withoutInfobar,
          headful: changeHellos(headful, (hello, resumption) =>
            resumption ? { ...hello, cipherSuites: ["GREASE", 4865] } : hello)
        },
        ...Object.fromEntries(
          [
            { identities: [192, 192], binders: [32, 32] },
            { identities: [192], binders: [0] },
            { identities: [192], binders: [48] },
            { identities: [1], binders: [32] }
          ].map((psk) => [`a pre-shared key of ${JSON.stringify(psk)}`, {
            xrio,
            withoutInfobar,
            headful: changeHellos(headful, (hello, resumption) =>
              resumption ? { ...hello, extensions: { ...hello.extensions, "41": psk } } : hello)
          }])
        ),
        "an additional full handshake": {
          xrio,
          withoutInfobar,
          headful: changeHellos(headful, (hello, resumption) =>
            resumption
              ? {
                ...hello,
                extensionTypes: hello.extensionTypes.filter((type) =>
                  type !== 41
                ),
                extensions: Object.fromEntries(
                  Object.entries(hello.extensions).filter(([type]) =>
                    type !== "41"
                  )
                )
              }
              : hello)
        },
        "a resumption without its tunnel": { xrio, withoutInfobar, headful: withProxied(headful, others) },
        "a tunnel unlike the first": {
          xrio,
          withoutInfobar,
          headful: withProxied(headful, [...others, {
            ...secondTunnel,
            headers: [...secondTunnel.headers, ["Proxy-Authorization", "Basic"]]
          }])
        },
        "Xrio Browser's resumption": { xrio: headful, headful: xrio, withoutInfobar }
      }
      for (const [name, readings] of Object.entries(variants)) {
        const comparison = withIntermittent(readings)
        assert.isFalse(passes(comparison), name)
        assert.deepStrictEqual(comparison.intermittent, [], name)
      }
    }))

  it.effect("keeps full handshakes and every other network difference strict beside it", () =>
    Effect.gen(function*() {
      const readings = yield* parsedAgain
      const unallowed = (changed: Reading) => {
        const comparison = withIntermittent({ ...readings, xrio: changed })
        assert.deepStrictEqual(comparison.intermittent, preconnect)
        assert.isFalse(passes(comparison))
        return comparison.differences.filter(({ allowed }) => allowed === undefined).map(({ path }) => path)
      }
      assert.includeMembers(
        unallowed(changeHellos(readings.xrio, (hello) => ({ ...hello, cipherSuites: ["GREASE", 4865] }))),
        ["network.tls.first.cipherSuites", "network.tls.hellos"]
      )
      assert.includeMembers(unallowed(withNetwork(readings.xrio, (network) => ({ ...network, http2: [] }))), [
        "network.http2.starts"
      ])
      const [firstTunnel] = tunnels(readings.xrio)
      assert.isDefined(firstTunnel)
      assert.deepStrictEqual(
        unallowed(withProxied(readings.xrio, [{ ...firstTunnel, headers: [...firstTunnel.headers, ["Via", "x"]] }])),
        ["proxy.CONNECT tls-site#1.header.via", "proxy.CONNECT tls-site#1.names"]
      )
    }))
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
  version: "154.0.8037.97",
  report: { results: { main: { identity: { webdriver: main } }, frame: { identity: { webdriver: frame } } } },
  requests: [],
  network: noNetwork,
  proxied: [],
  elsewhere: [],
  detectors: {}
})

describe("compare", () => {
  const base = { webdriver: false, languages: ["en-US"] }

  it("passes when every path is equal", () => {
    const comparison = compare(readings(base, base, base, base), [])
    assert.isTrue(passes(comparison))
    // Two page paths, the two kinds of TLS connection's counts and ClientHellos, and the HTTP/2 starts.
    assert.strictEqual(comparison.compared, 7)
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
