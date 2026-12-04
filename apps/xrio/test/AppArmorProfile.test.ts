// SPDX-License-Identifier: AGPL-3.0-only
import { assert, describe, it } from "@effect/vitest"
import { Schema } from "effect"
import {
  covers,
  instructions,
  profile,
  profileFile,
  profileName,
  refusedOn,
  unreadablePath
} from "../src/AppArmorProfile.ts"

/** The profile named `name` for `attachment`, as AppArmor reads its file. */
const expected = (name: string, attachment: string) =>
  [
    "abi <abi/4.0>,",
    "include <tunables/global>",
    "",
    `profile ${name} ${attachment} flags=(unconfined) {`,
    "  userns,",
    "",
    "  # Site-specific additions and overrides. See local/README for details.",
    `  include if exists <local/${name}>`,
    "}"
  ].join("\n")

/** The path a quoted AppArmor path names: its escapes read back as the characters they stand for. */
const unquoted = (quoted: string) => quoted.slice(1, -1).replace(/\\(.)/gu, "$1")

/** The quoted path a profile attaches to. */
const attachmentOf = (text: string) => /^profile xrio-browser-[0-9a-f]{12} (".*") flags=/mu.exec(text)?.[1] ?? ""

describe("AppArmorProfile", () => {
  it("gives a named browser's file user namespaces alone, in the form of Chrome's own packaged profile", () => {
    const file = { _tag: "File", path: "/opt/xrio browser/chrome" } as const
    assert.strictEqual(profile(file), expected(profileName(file), "\"/opt/xrio browser/chrome\""))
  })

  it("names the browser of each folder one level inside a browser directory", () => {
    const builds = { _tag: "Builds", directory: "/home/u/.cache/xrio/browsers" } as const
    assert.strictEqual(profile(builds), expected(profileName(builds), "\"/home/u/.cache/xrio/browsers/*/chrome\""))
  })

  it("names each profile, and its file, for the path it is for, so that one for another path is not replaced", () => {
    const first = { _tag: "Builds", directory: "/home/a/.cache/xrio/browsers" } as const
    const second = { _tag: "Builds", directory: "/home/b/.cache/xrio/browsers" } as const
    assert.match(profileName(first), /^xrio-browser-[0-9a-f]{12}$/u)
    assert.notStrictEqual(profileName(first), profileName(second))
    assert.notStrictEqual(profileName(first), profileName({ _tag: "File", path: "/opt/xrio-browser/chrome" }))
    // The same path, the same name, so that the command run again replaces its own profile.
    assert.strictEqual(profileName(first), profileName({ _tag: "Builds", directory: first.directory }))
    assert.strictEqual(profileFile(first), `/etc/apparmor.d/${profileName(first)}`)
  })

  it("covers a build one folder down in a browser directory, its browser at chrome, and no other file", () => {
    const builds = { _tag: "Builds", directory: "/home/u/browsers" } as const
    assert.isTrue(covers(builds, "/home/u/browsers/156.0.8078.80/chrome"))
    assert.isTrue(covers(builds, "/home/u/browsers/.installing-0123456789abcdef/chrome"))
    assert.isFalse(covers(builds, "/home/u/browsers/156.0.8078.80/bin/chrome"))
    assert.isFalse(covers(builds, "/home/u/browsers/chrome"))
    assert.isFalse(covers(builds, "/home/u/browsers/156.0.8078.80/chromium"))
    assert.isFalse(covers(builds, "/home/u/browsers-old/156.0.8078.80/chrome"))
    assert.isTrue(covers({ _tag: "File", path: "/opt/x/chrome" }, "/opt/x/chrome"))
    assert.isFalse(covers({ _tag: "File", path: "/opt/x/chrome" }, "/opt/y/chrome"))
  })

  it("judges the build this release runs, both ways, says what the profile covers, and names no other build", () => {
    const builds = { _tag: "Builds", directory: "/home/u/browsers" } as const
    const elsewhere = instructions(builds, {
      version: "156.0.8078.80",
      executablePath: "/home/u/browsers/156.0.8078.80/bin/it's chrome"
    }) ?? ""
    assert.include(
      elsewhere,
      "# The build this release of xrio runs, 156.0.8078.80, is not covered, since its browser does not resolve to "
        + "chrome one folder down: run xrio browser apparmor-profile --browser "
        + "'/home/u/browsers/156.0.8078.80/bin/it'\\''s chrome' for a profile of its own."
    )
    const covered =
      instructions(builds, { version: "156.0.8078.80", executablePath: "/home/u/browsers/156.0.8078.80/chrome" }) ?? ""
    assert.notInclude(covered, "is not covered, since")
    const none = instructions(builds) ?? ""
    assert.notInclude(none, "is not covered, since")
    for (const text of [elsewhere, covered, none]) {
      // Once, plainly: what it covers, and that builds of another release are that release's to check.
      assert.include(
        text,
        "# This profile covers chrome one folder inside the browser directory. Only the build this release of xrio "
          + "runs is checked here: builds that another release of xrio installed or points at are not examined, and a "
          + "browser that fails to start under another release is checked by that release of xrio browser "
          + "apparmor-profile."
      )
      assert.strictEqual(text.split("builds that another release of xrio installed").length, 2)
      // A later build whose browser resolves elsewhere, which an update cannot install here, and what to do.
      assert.include(
        text,
        "# A build whose browser does not resolve to chrome at the top of its folder, as from a release list that "
          + "names its browser elsewhere in its archive, or an archive whose chrome is a link elsewhere, is not covered, "
          + "so on a host that restricts user namespaces xrio browser update cannot install one: it starts each build "
          + "before making it current. For such a build, unpack its archive by hand where only root can write, name "
          + "its browser with --browser, and run this command again for a profile of that file."
      )
    }
    const file = instructions({ _tag: "File", path: "/opt/x/chrome" }) ?? ""
    assert.notInclude(file, "cover")
  })

  it("says what shows that a browser that still fails with the profile loaded has met the limit on user namespaces, and that a chroot gives none", () => {
    for (
      const attachment of [
        { _tag: "File", path: "/opt/x/chrome" },
        { _tag: "Builds", directory: "/home/u/.cache/xrio/browsers" }
      ] as const
    ) {
      assert.include(
        instructions(attachment) ?? "",
        "# If the browser still fails to start with this profile loaded, the user who runs it may already have created "
          + "as many user namespaces as user.max_user_namespaces allows, which no profile raises: unshare --user true, "
          + "run as that user, then fails with No space left on device. A browser started inside a chroot cannot have "
          + "user namespaces either, with this profile or without it.\n# An administrator installs the profile as "
      )
    }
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
    const file = { _tag: "File", path: "/opt/xrio-browser/chrome" } as const
    const text = instructions(file) ?? ""
    const lines = text.split("\n")
    const install = lines.indexOf(`sudo tee ${profileFile(file)} > /dev/null <<'EOF'`)
    assert.isAbove(install, 0)
    for (const line of lines.slice(0, install)) assert.match(line, /^# /u)
    // The comments name the file the commands write.
    assert.include(lines[install - 1], `installs the profile as ${profileFile(file)}`)
    assert.strictEqual(
      lines.slice(install + 1, -2).join("\n"),
      expected(profileName(file), "\"/opt/xrio-browser/chrome\"")
    )
    assert.deepStrictEqual(lines.slice(-2), ["EOF", `sudo apparmor_parser -r ${profileFile(file)}`])
  })

  it("says that whoever can write the path, or a folder on the way to it, gets user namespaces, and what to do", () => {
    for (
      const text of [
        instructions({ _tag: "File", path: "/opt/xrio-browser/chrome" }) ?? "",
        instructions({ _tag: "Builds", directory: "/home/u/.cache/xrio/browsers" }) ?? "",
        instructions({ _tag: "Builds", directory: "/home/u/b" }, { version: "1.0.0.0", executablePath: "/x/it's" }) ??
          ""
      ]
    ) {
      assert.include(text, "or rename or replace a folder on the way to it, can give them to a program of their own")
      assert.include(text, "only root can write the browser, its folder and every folder above them")
      // Quotes in pairs in each comment, which a shell that reads no comments would take for quotes.
      for (const line of text.split("\n").filter((each) => each.startsWith("# "))) {
        // A backslash's apostrophe, as in a path quoted for a shell, is the character itself.
        assert.strictEqual(line.replaceAll("\\'", "").split("'").length % 2, 1, line)
      }
      // Never the flag, nor lifting the restriction for the whole host.
      assert.notInclude(text, "no-sandbox")
      assert.notInclude(text, "apparmor_restrict_unprivileged_userns")
    }
  })
})
