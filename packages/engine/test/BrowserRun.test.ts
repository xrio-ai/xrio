// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as BrowserRun from "../src/BrowserRun.ts"
import * as StorageState from "../src/StorageState.ts"

const temporaryState = Effect.fn("BrowserRunTest.temporaryState")(() =>
  Effect.acquireRelease(
    Effect.promise(async () => realpath(await mkdtemp(join(tmpdir(), "xrio-browser-state-")))),
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true }))
  )
)
const options = {
  ownerPath: "/owner",
  browser: {
    executablePath: "/browser",
    headless: true,
    screen: { width: 1920, height: 1080 },
    webRtcPolicy: "default",
    environment: {}
  }
} satisfies typeof BrowserRun.Options.Type
const extraOptions = { ...options, userDataDirectory: "/unowned" }
const extraBrowser = { ...options.browser, arguments: ["--user-data-dir=/unowned"] }
const extraScreen = { ...options.browser.screen, scale: 2 }
const invalid: ReadonlyArray<readonly [string, typeof BrowserRun.Options.Type]> = [
  ["relative owner", { ...options, ownerPath: "relative-owner" }],
  ["NUL owner", { ...options, ownerPath: "/owner\0" }],
  ["relative browser", { ...options, browser: { ...options.browser, executablePath: "browser" } }],
  ["NUL browser", { ...options, browser: { ...options.browser, executablePath: "/browser\0" } }],
  ["zero width", { ...options, browser: { ...options.browser, screen: { width: 0, height: 1080 } } }],
  ["negative height", { ...options, browser: { ...options.browser, screen: { width: 1920, height: -1 } } }],
  ["fractional width", { ...options, browser: { ...options.browser, screen: { width: 1.5, height: 1080 } } }],
  ["infinite height", { ...options, browser: { ...options.browser, screen: { width: 1920, height: Infinity } } }],
  ["NaN width", { ...options, browser: { ...options.browser, screen: { width: NaN, height: 1080 } } }],
  ["zero work timeout", { ...options, workTimeoutMillis: 0 }],
  ["negative work timeout", { ...options, workTimeoutMillis: -1 }],
  ["large work timeout", { ...options, workTimeoutMillis: 300_001 }],
  ["fractional work timeout", { ...options, workTimeoutMillis: 1.5 }],
  ["infinite work timeout", { ...options, workTimeoutMillis: Infinity }],
  ["NaN work timeout", { ...options, workTimeoutMillis: NaN }],
  ["zero start timeout", { ...options, startTimeoutMillis: 0 }],
  ["large start timeout", { ...options, startTimeoutMillis: 60_001 }],
  ["fractional close timeout", { ...options, closeTimeoutMillis: 1.5 }],
  ["negative retirement timeout", { ...options, retirementTimeoutMillis: -1 }],
  ["infinite retirement timeout", { ...options, retirementTimeoutMillis: Infinity }],
  ["empty environment name", { ...options, browser: { ...options.browser, environment: { "": "value" } } }],
  ["equals environment name", { ...options, browser: { ...options.browser, environment: { "A=B": "value" } } }],
  ["NUL environment name", { ...options, browser: { ...options.browser, environment: { "A\0": "value" } } }],
  ["NUL environment value", { ...options, browser: { ...options.browser, environment: { A: "value\0" } } }],
  ["caller profile path", extraOptions],
  ["caller switches", { ...options, browser: extraBrowser }],
  ["extra screen property", { ...options, browser: { ...options.browser, screen: extraScreen } }]
]

describe.skipIf(process.getuid === undefined)("owned Browser lifetime", () => {
  it.effect.each(invalid)("rejects %s before allocating a Run", ([, input]) =>
    Effect.scoped(Effect.gen(function*() {
      const state = yield* StorageState.make({ directory: yield* temporaryState() })
      let invoked = false
      const result = yield* BrowserRun.use(input, () =>
        Effect.sync(() => {
          invoked = true
        })).pipe(
          Effect.provideService(StorageState.StorageState, state),
          Effect.result
        )
      assert.strictEqual(result._tag, "Failure")
      if (result._tag === "Failure") assert.strictEqual(result.failure._tag, "BrowserRunConfigurationError")
      assert.isFalse(invoked)
      assert.deepStrictEqual(yield* state.list(), [])
    })))

  it.effect.skipIf(process.platform === "linux")(
    "rejects an unsupported host before native allocation",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const state = yield* StorageState.make({ directory: yield* temporaryState() })
        const error = yield* BrowserRun.use(options, () => Effect.succeed("unreachable"))
          .pipe(Effect.provideService(StorageState.StorageState, state), Effect.flip)
        assert.strictEqual(error._tag, "BrowserRunConfigurationError")
        assert.deepStrictEqual(yield* state.list(), [])
      }))
  )
})

const decodeOptions = Schema.decodeUnknownEffect(BrowserRun.Options, { onExcessProperty: "error" })
const decodeClose = Schema.decodeUnknownEffect(BrowserRun.Close, { onExcessProperty: "error" })
it.effect.prop(
  "admits only bounded integer timeouts at the configuration boundary",
  [Schema.Int],
  ([timeout]) =>
    Effect.gen(function*() {
      const result = yield* decodeOptions({ ...options, closeTimeoutMillis: timeout }).pipe(Effect.result)
      assert.strictEqual(result._tag, timeout >= 1 && timeout <= 60_000 ? "Success" : "Failure")
    })
)
it.effect.prop(
  "admits only bounded integer work budgets at the configuration boundary",
  [Schema.Int],
  ([timeout]) =>
    Effect.gen(function*() {
      const result = yield* decodeOptions({ ...options, workTimeoutMillis: timeout }).pipe(Effect.result)
      assert.strictEqual(result._tag, timeout >= 1 && timeout <= 300_000 ? "Success" : "Failure")
    })
)
it.effect("accepts both work budget bounds and omission", () =>
  Effect.gen(function*() {
    for (const workTimeoutMillis of [1, 300_000]) {
      assert.strictEqual((yield* decodeOptions({ ...options, workTimeoutMillis })).workTimeoutMillis, workTimeoutMillis)
    }
    assert.isUndefined((yield* decodeOptions(options)).workTimeoutMillis)
  }))
it.effect.prop("admits only positive integer screen dimensions", [Schema.Int], ([width]) =>
  Effect.gen(function*() {
    const result = yield* decodeOptions({
      ...options,
      browser: { ...options.browser, screen: { width, height: 1080 } }
    }).pipe(Effect.result)
    assert.strictEqual(result._tag, width > 0 ? "Success" : "Failure")
  }))
it.effect.prop(
  "admits only absolute NUL-free executable paths",
  [Schema.String],
  ([executablePath]) =>
    Effect.gen(function*() {
      const result = yield* decodeOptions({ ...options, browser: { ...options.browser, executablePath } })
        .pipe(Effect.result)
      assert.strictEqual(
        result._tag,
        executablePath.startsWith("/") && !executablePath.includes("\0") ? "Success" : "Failure"
      )
    })
)
it.effect("admits both close observations and refuses ambiguous reports", () =>
  Effect.gen(function*() {
    assert.deepStrictEqual(yield* decodeClose({ _tag: "Requested" }), { _tag: "Requested" })
    const errorTags: ReadonlyArray<"CdpConnectionClosed" | "CdpProtocolError" | "CdpTimeout"> = [
      "CdpConnectionClosed",
      "CdpProtocolError",
      "CdpTimeout"
    ]
    for (const errorTag of errorTags) {
      assert.deepStrictEqual(yield* decodeClose({ _tag: "Unavailable", errorTag }), { _tag: "Unavailable", errorTag })
    }
    for (
      const value of [
        { _tag: "Requested", errorTag: "CdpTimeout" },
        { _tag: "Unavailable" },
        { _tag: "Unavailable", errorTag: "StorageOwnershipRetainedError" },
        { _tag: "Unavailable", errorTag: "CdpTimeout", reason: "private payload" },
        { _tag: "Completed" }
      ]
    ) {
      assert.strictEqual((yield* decodeClose(value).pipe(Effect.result))._tag, "Failure")
    }
  }))
it.effect.prop(
  "accepts only the declared CDP failure tags for unavailable close",
  [Schema.String],
  ([errorTag]) =>
    Effect.gen(function*() {
      const result = yield* decodeClose({ _tag: "Unavailable", errorTag }).pipe(Effect.result)
      assert.strictEqual(
        result._tag,
        ["CdpConnectionClosed", "CdpProtocolError", "CdpTimeout"].includes(errorTag) ? "Success" : "Failure"
      )
    })
)
