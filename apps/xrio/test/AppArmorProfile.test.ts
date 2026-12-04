// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import { instructions, profile, profileFile, refusedOn, unreadablePath } from "../src/AppArmorProfile.ts"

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
    "names any path without a control or format character exactly, as the test reads AppArmor's escapes back",
    // oxlint-disable-next-line no-control-regex -- the characters it refuses are what the paths leave out.
    [Schema.String.check(Schema.isPattern(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]*$/u))],
    ([name]) => {
      const path = `/opt/${name}/chrome`
      assert.strictEqual(unquoted(attachmentOf(profile({ _tag: "File", path }) ?? "")), path)
    }
  )

  it("writes no profile for a path holding a character xrio escapes when it writes a path, and says why", () => {
    // C0 and C1 controls, DEL, a line separator and format characters: a right-to-left override and a zero-width space.
    for (
      const path of [
        "/opt/a\nb",
        "/opt/a\tb",
        "/opt/a\u007fb",
        "/opt/a\u0085b",
        "/opt/a\u2028b",
        "/opt/a\u202eb",
        "/opt/a\u200bb"
      ]
    ) {
      assert.isUndefined(profile({ _tag: "File", path: `${path}/chrome` }), JSON.stringify(path))
      assert.isUndefined(instructions({ _tag: "Builds", directory: path }), JSON.stringify(path))
    }
    assert.strictEqual(
      unreadablePath({ _tag: "Builds", directory: "/opt/a\tb" }),
      "The browser directory's path holds a control or format character, and xrio writes no profile for it, since "
        + "the path the administrator reads would not be the one it names"
    )
  })

  it("is refused on any system but Linux, whose AppArmor it is", () => {
    assert.isUndefined(refusedOn("linux"))
    for (const platform of ["darwin", "win32", "freebsd"] as const) {
      assert.strictEqual(refusedOn(platform), "AppArmor is Linux's: the browser needs no profile on this system")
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

  it("says that whoever can write the path, or a folder on the way to it, gets user namespaces, and what to do", () => {
    for (
      const text of [
        instructions({ _tag: "File", path: "/opt/xrio-browser/chrome" }) ?? "",
        instructions({ _tag: "Builds", directory: "/home/u/.cache/xrio/browsers" }) ?? ""
      ]
    ) {
      assert.include(text, "or rename or replace a folder on the way to it, can give them to a program of their own")
      assert.include(text, "only root can write the browser, its folder and every folder above them")
      // No apostrophe in a comment, which a shell that reads no comments would take for a quote.
      for (const line of text.split("\n").filter((each) => each.startsWith("# "))) assert.notInclude(line, "'", line)
      // Never the flag, nor lifting the restriction for the whole host.
      assert.notInclude(text, "no-sandbox")
      assert.notInclude(text, "apparmor_restrict_unprivileged_userns")
    }
  })
})
