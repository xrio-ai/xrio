// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { passesForBuild } from "./LogCheck.ts"

const heading = "::error::A browser process hit a native fatal assertion:"
const baseline =
  "/tmp/x/driver-test.log:12:[74:74:1009/213959.498153:FATAL:third_party/blink/renderer/core/css/remote_font_face_source.cc:367] DCHECK failed: temporary_font. "
const failed = (...lines: ReadonlyArray<string>) => ({ passed: false, output: `${lines.join("\n")}\n` })

const Process = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4_194_304 }))
const LineNumber = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 }))
// A file name's characters, each a digit of base 36; none for the form without a file name.
const FileName = Schema.UndefinedOr(
  Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 35 }))).check(Schema.isBetweenLength(1, 8))
)
const Assertions = Schema.Array(Schema.Tuple([Process, Process, LineNumber, FileName])).check(
  Schema.isBetweenLength(1, 4)
)
const Mutation = Schema.Literals([
  "source file",
  "source line",
  "message",
  "severity",
  "dangling pointer",
  "incomplete capture"
])
const Position = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))

/** The baseline as the check prints it: with the process and time the browser gave it, after its file and line. */
const baselineAt = ([process, thread, line, file]: typeof Assertions.Type[number]) => {
  const name = file?.map((digit) => digit.toString(36)).join("")
  return `${
    name === undefined ? "" : `/tmp/${name}/driver-${name}.log:`
  }${line}:[${process}:${thread}:1009/225513.557606:FATAL:third_party/blink/renderer/core/css/remote_font_face_source.cc:367] DCHECK failed: temporary_font. `
}

/** Lines that are not the baseline, each made from one. */
const mutations: Record<typeof Mutation.Type, (line: string) => string> = {
  "source file": (line) => line.replace("remote_font_face_source.cc", "font_fallback_list.cc"),
  "source line": (line) => line.replace(".cc:367]", ".cc:368]"),
  message: (line) => line.replace("temporary_font.", "temporary_font_data."),
  severity: (line) => line.replace(":FATAL:", ":ERROR:"),
  "dangling pointer": () => "/tmp/x/driver-test.log:40:[DanglingPtr](1/3) A raw_ptr/raw_ref is dangling.",
  "incomplete capture": () =>
    "::error::/tmp/x/driver-test.log does not end with \"[xrio] stderr kept in full\", so it may be missing lines: x"
}

describe("passesForBuild", () => {
  it.prop(
    "accepts the baseline alone, with any process, time, line and file, on an AddressSanitizer build only",
    [Assertions],
    ([assertions]) => {
      const result = failed(heading, ...assertions.map(baselineAt))
      assert.isTrue(passesForBuild(result, "asan"))
      assert.isFalse(passesForBuild(result, "dcheck"))
      assert.isFalse(passesForBuild(result, undefined))
    }
  )

  it.prop(
    "rejects the baseline beside anything else the check reports, wherever it is",
    [Assertions, Mutation, Position],
    ([assertions, mutation, position]) => {
      const lines = assertions.map(baselineAt)
      lines.splice(position % (lines.length + 1), 0, mutations[mutation](lines[0] ?? ""))
      assert.isFalse(passesForBuild(failed(heading, ...lines), "asan"))
    }
  )

  it("accepts a pass on every build", () => {
    for (const variant of [undefined, "dcheck", "asan"]) {
      assert.isTrue(passesForBuild({ passed: true, output: "1 browser stderr files" }, variant))
    }
  })

  it("accepts a failure on the recorded font baseline alone, on an AddressSanitizer build only", () => {
    assert.isTrue(passesForBuild(failed(heading, baseline), "asan"))
    assert.isTrue(passesForBuild(failed(heading, baseline, baseline), "asan"))
    // As the check prints it when it read one file: no file name.
    assert.isTrue(passesForBuild(failed(heading, baseline.replace("/tmp/x/driver-test.log:", "")), "asan"))
    assert.isFalse(passesForBuild(failed(heading, baseline), "dcheck"))
    assert.isFalse(passesForBuild(failed(heading, baseline), undefined))
  })

  it("rejects any other assertion, or the baseline beside one, on an AddressSanitizer build", () => {
    const other =
      "/tmp/x/driver-test.log:13:[74:74:1009/213959.600000:FATAL:third_party/blink/common/chrome_debug_urls.cc:257] DCHECK failed: false. Intentional DCHECK."
    assert.isFalse(passesForBuild(failed(heading, other), "asan"))
    assert.isFalse(passesForBuild(failed(heading, baseline, other), "asan"))
    assert.isFalse(
      passesForBuild(
        failed(heading, baseline, "/tmp/x/driver-test.log:14:[DanglingPtr](1/3) A raw_ptr/raw_ref is dangling."),
        "asan"
      )
    )
    assert.isFalse(passesForBuild(failed(heading, other.replace("/tmp/x/driver-test.log:", "")), "asan"))
    // The same file and line, another assertion there.
    assert.isFalse(passesForBuild(failed(heading, baseline.replace("temporary_font", "font_data")), "asan"))
  })

  it("rejects a file not kept in full, or no stderr, on an AddressSanitizer build", () => {
    assert.isFalse(passesForBuild(
      failed(
        "::error::/tmp/x/driver-test.log does not end with \"[xrio] stderr kept in full\", so it may be missing lines: x"
      ),
      "asan"
    ))
    assert.isFalse(
      passesForBuild(
        failed(
          heading,
          baseline,
          "::error::/tmp/x/driver-test.log does not end with \"[xrio] stderr kept in full\", so it may be missing lines: x"
        ),
        "asan"
      )
    )
    assert.isFalse(
      passesForBuild(
        failed("::error::No browser stderr in /tmp/x: the launchers kept none, so nothing could be checked."),
        "asan"
      )
    )
    assert.isFalse(passesForBuild(failed(heading), "asan"))
  })
})
