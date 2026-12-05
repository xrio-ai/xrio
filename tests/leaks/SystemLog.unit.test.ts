// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema, Stream } from "effect"
import { entryIn, entryOf, readSystemLog } from "./SystemLog.ts"

const Hash = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9+/]{6}$/))
const Pid = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99999 }))
const Name = Schema.String.check(Schema.isPattern(/^[A-Za-z][\w .()-]{0,30}$/))
const QueryType = Schema.Literals(["A", "AAAA", "HTTPS", "PTR"])

/** mDNSResponder's message for a lookup's start, as macOS 27 writes it. */
const started = (hash: string, type: string, pid: number, name: string) =>
  `[R12033] DNSServiceQueryRecord START -- qname: <private> <dn:${hash}>, qtype: ${type}, flags: 0x1D000, ` +
  `interface index: 0, client pid: ${pid} (${name}), name hash: <dn:${hash}>`

describe("entryOf", () => {
  it.prop(
    "reads a lookup's hash and the process it is for, whatever the process is called",
    [Hash, QueryType, Pid, Name],
    ([hash, type, pid, name]) => {
      assert.deepStrictEqual(entryOf("mDNSResponder", started(hash, type, pid, name)), {
        _tag: "Lookup",
        hash,
        pid,
        process: name
      })
    }
  )

  it("reads a lookup through getaddrinfo, and nothing from a connection's start or a lookup's end", () => {
    assert.deepStrictEqual(
      entryOf(
        "mDNSResponder",
        "[R12040] DNSServiceGetAddrInfo START -- hostname: <private> <dn:m0D4Hw>, client pid: 88379 (node)"
      ),
      { _tag: "Lookup", hash: "m0D4Hw", pid: 88379, process: "node" }
    )
    assert.isUndefined(
      entryOf("mDNSResponder", "[R12032] DNSServiceCreateConnection START PID[86867](Chromium Helper)")
    )
    assert.isUndefined(
      entryOf("mDNSResponder", "[R12033] DNSServiceQueryRecord STOP -- qname: <private> <dn:pcY4nA>, client pid: 7 (x)")
    )
  })

  it("reads the application a background download session is for, and nothing from a task's lines", () => {
    assert.deepStrictEqual(
      entryOf(
        "nsurlsessiond",
        "NDSession <D5A2B6D0-DC3B-4FA6-8846-AF6FA510C66D> Session <D5A2B6D0-DC3B-4FA6-8846-AF6FA510C66D> " +
          "is for <com.apple.osascript>.<<private>> using"
      ),
      { _tag: "DownloadSession", bundleIdentifier: "com.apple.osascript" }
    )
    assert.isUndefined(
      entryOf("nsurlsessiond", "Task <4442E8BB-E12F-481F-9000-8C6E995AA0AF>.<1> is for <<private>>.<<private>>.<1>")
    )
    assert.isUndefined(entryOf("trustd", started("pcY4nA", "A", 7, "Chromium")))
  })
})

describe("entryIn", () => {
  it.prop(
    "reads any entry's message as entryOf does, by the service its image's path names",
    [
      Schema.Literals(["/usr/sbin/mDNSResponder", "/usr/libexec/nsurlsessiond", "/usr/libexec/trustd"]),
      Hash,
      QueryType,
      Pid,
      Name
    ],
    ([path, hash, type, pid, name]) => {
      const message = started(hash, type, pid, name)
      const line = JSON.stringify({ processImagePath: path, eventMessage: message, processID: 533 })
      assert.deepStrictEqual(entryIn(line), entryOf(path.split("/").at(-1) ?? "", message))
    }
  )

  it("reads an entry of `log stream --style ndjson` by the service that wrote it", () => {
    const line = JSON.stringify({
      processImagePath: "/usr/sbin/mDNSResponder",
      eventMessage: started("pcY4nA", "A", 86867, "Chromium Helper"),
      timestamp: "2026-12-05 13:08:25.442000+0300"
    })
    assert.deepStrictEqual(entryIn(line), { _tag: "Lookup", hash: "pcY4nA", pid: 86867, process: "Chromium Helper" })
  })

  it("reads nothing from the stream's first line, a line that is not JSON, or an entry missing a field", () => {
    assert.isUndefined(entryIn("Filtering the log data using \"process == \\\"mDNSResponder\\\"\""))
    assert.isUndefined(entryIn("{not json"))
    assert.isUndefined(entryIn(JSON.stringify({ eventMessage: started("pcY4nA", "A", 7, "x") })))
  })
})

describe("readSystemLog", () => {
  const lines = [
    "Filtering the log data using \"process == \\\"mDNSResponder\\\"\"",
    JSON.stringify({
      processImagePath: "/usr/sbin/mDNSResponder",
      eventMessage: started("pcY4nA", "A", 86867, "Chromium Helper")
    })
  ]

  it.live("gives what it has read while the log goes on", () =>
    Effect.gen(function*() {
      const log = yield* readSystemLog(Stream.concat(Stream.fromIterable(lines), Stream.never))
      yield* Effect.sleep("50 millis")
      assert.deepStrictEqual(yield* log.entries, [
        { _tag: "Lookup", hash: "pcY4nA", pid: 86867, process: "Chromium Helper" }
      ])
    }).pipe(Effect.scoped))

  it.live("fails once the log has ended, rather than read a quiet machine", () =>
    Effect.gen(function*() {
      const log = yield* readSystemLog(Stream.fromIterable(lines))
      yield* Effect.sleep("50 millis")
      const failure = yield* Effect.flip(log.entries)
      assert.include(failure.message, "log stream ended while the machine was watched")
    }).pipe(Effect.scoped))
})
