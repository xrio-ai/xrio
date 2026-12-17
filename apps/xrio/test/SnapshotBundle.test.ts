// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Effect, Result } from "effect"
import { lazyRequires } from "../scripts/SnapshotBundle.ts"

/** What `lazyRequires` makes of `code`: the code, or why it fails. */
const rewrite = (code: string) =>
  Effect.runSync(Effect.result(lazyRequires(code))).pipe(Result.match({
    onSuccess: (rewritten): { readonly rewritten?: string; readonly refused?: string } => ({ rewritten }),
    onFailure: (failure): { readonly rewritten?: string; readonly refused?: string } => ({ refused: failure.reason })
  }))

describe("the startup snapshot's bundle's requires", () => {
  it("requires each of Node's modules as it is first used, but those the bundle needs as it loads", () => {
    const code = [
      "let node_path = require(\"node:path\");",
      "let node_fs = require(\"node:fs\");",
      "node_fs = __toESM(node_fs, 1);",
      "let node_http = require(\"node:http\");",
      "readFileSync(node_fs.readFileSync)"
    ].join("\n")
    const rewritten = rewrite(code).rewritten ?? assert.fail("refused")
    assert.include(rewritten, "let node_path = require(\"node:path\");")
    assert.include(rewritten, "let node_fs = __xrioLazyRequire(\"node:fs\");")
    assert.include(rewritten, "let node_http = __xrioLazyRequire(\"node:http\");")
    assert.notInclude(rewritten, "__toESM(node_fs")
    assert.isBelow(rewritten.indexOf("const __xrioLazyRequire"), rewritten.indexOf("let node_path"))
  })

  it("fails where any of them is required or wrapped in a form it does not rewrite, or none is found", () => {
    const rewritten = "let node_fs = require(\"node:fs\");\n"
    const refusals = [
      `${rewritten}var node_http = /*#__PURE__*/ require("node:http");`,
      `${rewritten}const http = require("node:http");`,
      `${rewritten}const { request } = require$1("node:https");`,
      `${rewritten}let node_tls$1 = require("node:tls")`,
      `${rewritten}node_fs = __toESM(node_fs);`,
      "let node_path = require(\"node:path\");"
    ]
    for (const code of refusals) assert.isDefined(rewrite(code).refused, code)
  })
})
