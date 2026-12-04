// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { instructions, profile, profileFile } from "../src/AppArmorProfile.ts"

/** The profile for `attachment`, as AppArmor reads its file. */
const expected = (attachment: string) =>
  [
    "abi <abi/4.0>,",
    "include <tunables/global>",
    "",
    `profile xrio-browser ${attachment} flags=(unconfined) {`,
    "  userns,",
    "",
    "  # Site-specific additions and overrides. See local/README for details.",
    "  include if exists <local/xrio-browser>",
    "}"
  ].join("\n")

/** The path a quoted AppArmor path names: its escapes read back as the characters they stand for. */
const unquoted = (quoted: string) => quoted.slice(1, -1).replace(/\\(.)/gu, "$1")

/** The quoted path a profile attaches to. */
const attachmentOf = (text: string) => /^profile xrio-browser (".*") flags=/mu.exec(text)?.[1] ?? ""

describe("AppArmorProfile", () => {
  it("gives a named browser's file user namespaces alone, in the form of Chrome's own packaged profile", () => {
    assert.strictEqual(
      profile({ _tag: "File", path: "/opt/xrio browser/chrome" }),
      expected("\"/opt/xrio browser/chrome\"")
    )
  })

  it("names the browser of each folder one level inside a browser directory", () => {
    assert.strictEqual(
      profile({ _tag: "Builds", directory: "/home/u/.cache/xrio/browsers" }),
      expected("\"/home/u/.cache/xrio/browsers/*/chrome\"")
    )
  })

  it("escapes what AppArmor reads as a pattern, a variable or a quote's end, in a file's path and a directory's", () => {
    assert.strictEqual(
      attachmentOf(profile({ _tag: "File", path: "/opt/a*b?[c]{d}^e\\f\"g@{HOME}/chrome" }) ?? ""),
      "\"/opt/a\\*b\\?\\[c\\]\\{d\\}\\^e\\\\f\\\"g\\@\\{HOME\\}/chrome\""
    )
    assert.strictEqual(
      attachmentOf(profile({ _tag: "Builds", directory: "/srv/b*{x}" }) ?? ""),
      "\"/srv/b\\*\\{x\\}/*/chrome\""
    )
  })

  it.prop(
    "names any path without a control character exactly, as AppArmor reads its escapes back",
    // oxlint-disable-next-line no-control-regex -- the characters a profile cannot hold are what it leaves out.
    [Schema.String.check(Schema.isPattern(/^[^\u0000-\u001f\u007f]*$/u))],
    ([name]) => {
      const path = `/opt/${name}/chrome`
      assert.strictEqual(unquoted(attachmentOf(profile({ _tag: "File", path }) ?? "")), path)
    }
  )

  it("names no path holding a control character, which a profile's text cannot hold", () => {
    for (const path of ["/opt/a\nb/chrome", "/opt/a\tb/chrome", "/opt/a\u007fb/chrome"]) {
      assert.isUndefined(profile({ _tag: "File", path }), JSON.stringify(path))
      assert.isUndefined(instructions({ _tag: "Builds", directory: path }), JSON.stringify(path))
    }
  })

  it("writes why as comments, then the two commands that install and load the profile, ready for a shell", () => {
    const text = instructions({ _tag: "File", path: "/opt/xrio-browser/chrome" }) ?? ""
    const lines = text.split("\n")
    const install = lines.indexOf(`sudo tee ${profileFile} > /dev/null <<'EOF'`)
    assert.isAbove(install, 0)
    for (const line of lines.slice(0, install)) assert.match(line, /^# /u)
    assert.strictEqual(lines.slice(install + 1, -2).join("\n"), expected("\"/opt/xrio-browser/chrome\""))
    assert.deepStrictEqual(lines.slice(-2), ["EOF", `sudo apparmor_parser -r ${profileFile}`])
  })

  it("says that a path in a folder its user can write gives that user's files user namespaces, and what to do", () => {
    for (
      const text of [
        instructions({ _tag: "File", path: "/opt/xrio-browser/chrome" }) ?? "",
        instructions({ _tag: "Builds", directory: "/home/u/.cache/xrio/browsers" }) ?? ""
      ]
    ) {
      assert.include(text, "gives user namespaces to whatever that user puts at the path")
      assert.include(text, "unpack the archive in a folder only root can write")
      // Never the flag, nor lifting the restriction for the whole host.
      assert.notInclude(text, "no-sandbox")
      assert.notInclude(text, "apparmor_restrict_unprivileged_userns")
    }
  })
})
