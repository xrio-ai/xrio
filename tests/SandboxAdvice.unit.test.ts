// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Nothing the repository holds tells a user to run the browser without its
 * sandbox. On a Linux host that restricts unprivileged user namespaces, the
 * browser's sandbox cannot start, and Chromium's own message ends by
 * suggesting `--no-sandbox`; the fix Xrio gives instead is an AppArmor profile
 * that allows the browser alone those namespaces. Two other fixes are common
 * advice elsewhere, and neither is Xrio's: a switch that turns a sandbox off,
 * which leaves every page the browser opens unconfined, and setting
 * `kernel.apparmor_restrict_unprivileged_userns` to 0, which lifts the
 * restriction for every program on the host.
 *
 * So this test, which `pnpm check` runs in CI before a pull request can
 * merge, fails on each line of a file Git tracks, docs, messages and scripts
 * among them, that names a switch whose name turns a sandbox off, `--no-` or
 * `--disable-` with a name that ends in `sandbox`, or that sets the setting
 * to 0, in a `sysctl` assignment or by writing 0 to its file. Naming the
 * setting is allowed, since the docs say that it is what restricts the
 * namespaces and why turning it off is not the advice.
 *
 * A file that must name such a switch for another reason, as a test that
 * holds what the browser is never started with, is listed here with its
 * reason, and the whole file is allowed. A listed file that names no such
 * switch and sets nothing, or that is not in the repository, fails, so that
 * the list stays true. What the test cannot see is advice built at run time
 * from parts, or written in words that name no switch.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { assert, describe, it } from "vitest"
import { skipsOutsideCheckout, trackedFiles, withCheckout } from "./GitCheckout.ts"

/** The repository's root, above this file's folder. */
const root = fileURLToPath(new URL("../", import.meta.url))

/**
 * The files that may name a switch that turns a sandbox off, by their paths
 * from the root, each with why. None of them is read by a user as advice.
 */
const allowedFiles: ReadonlyMap<string, string> = new Map([
  [
    "packages/driver/test/RestrictedHost.ts",
    "what the browser printed on a host with the restriction, Chromium's advice whole, which the stand-in browser prints so that the tests show Xrio cutting it"
  ],
  ["packages/driver/test/Browser.test.ts", "the switches the browser is never started with"],
  [
    "packages/driver/test/Browser.integration.test.ts",
    "a browser started without its sandbox on purpose, to show that the Engine warns of it"
  ],
  ["tests/SandboxAdvice.unit.test.ts", "this test, which names what it looks for"]
])

/**
 * A switch of Chromium's whose name says it turns a sandbox off, with one
 * dash or two, as Chromium reads either: `--no-sandbox`, which turns every
 * one off, and those that turn off one of them, as `--disable-gpu-sandbox`,
 * `--disable-setuid-sandbox` or `--no-zygote-sandbox`.
 */
const sandboxSwitch = /(?<![\w-])--?(?:no|disable)-(?:[a-z\d]+-)*sandbox(?![\w-])/gi

/**
 * The ways a line sets `kernel.apparmor_restrict_unprivileged_userns` to 0:
 * an assignment, as `sysctl -w` and a file under `/etc/sysctl.d/` take it,
 * and `echo` or `printf` writing 0 into a command that names the setting's
 * file, as `echo 0 | sudo tee /proc/sys/kernel/...` does.
 */
const restrictionLifted: ReadonlyArray<RegExp> = [
  /apparmor_restrict_unprivileged_userns\s*=\s*["']?0(?![\d.])/,
  /\b(?:echo|printf)\b.*?["'\s]0(?![\d.]).*apparmor_restrict_unprivileged_userns/
]

/**
 * The advice to run without the sandbox in `text`, the file `file`'s, one
 * line for each switch a line names that turns a sandbox off and for each
 * line that sets the restriction's setting to 0, by the file's path and the
 * line's number.
 */
const adviceIn = (file: string, text: string): Array<string> =>
  text.split("\n").flatMap((line, index) =>
    Array.from(line.matchAll(sandboxSwitch), ([name]) => `names ${name}, a switch that turns the browser's sandbox off`)
      .concat(
        restrictionLifted.some((pattern) => pattern.test(line))
          ? ["sets kernel.apparmor_restrict_unprivileged_userns to 0, for every program"]
          : []
      )
      .map((what) => `${file}:${index + 1}: ${what}`)
  )

/**
 * What the checkout at `folder` holds of advice to run without the sandbox,
 * one line for each, by its path from it and the line's number: each line of
 * a file Git tracks, in Git's order, that names a switch that turns a
 * sandbox off or that sets the restriction's setting to 0, unless `allowed`
 * lists its file; then each file of `allowed` that is not in the checkout or
 * that holds neither.
 */
const sandboxAdviceFaults = (folder: string, allowed: ReadonlyMap<string, string> = allowedFiles): Array<string> => {
  const files = trackedFiles(folder)
  const advice = new Map(files.map((file) => [file, adviceIn(file, readFileSync(join(folder, file), "utf8"))]))
  const faults = files.flatMap((file) => allowed.has(file) ? [] : advice.get(file) ?? [])
  const stale = [...allowed.keys()].flatMap((file) => {
    const found = advice.get(file)
    if (found === undefined) {
      return [`${file}: allowed to name a switch that turns a sandbox off, but not in the repository`]
    }
    return found.length > 0
      ? []
      : [`${file}: allowed to name a switch that turns a sandbox off, but names none and sets nothing`]
  })
  return faults.concat(stale)
}

describe("advice to run the browser without its sandbox", () => {
  it.skipIf(skipsOutsideCheckout(root))("is in no file of the repository", () => {
    assert.deepStrictEqual(sandboxAdviceFaults(root), [])
  })

  it("is found in each switch that turns a sandbox off, and in each way of setting the restriction to 0", () => {
    const tracked = {
      "guide/flag.md": "If the browser does not start, pass `--no-sandbox`.\n",
      "guide/one-dash.md": "Or start it with -no-sandbox.\n",
      "guide/upper.md": "Or with --NO-SANDBOX.\n",
      "guide/one-layer.md":
        "Or turn off one layer:\n\n```sh\nchrome --disable-gpu-sandbox --disable-setuid-sandbox\n```\n",
      "src/message.ts": "export const advice = \"start it with --no-zygote-sandbox=1\"\n",
      "scripts/start.sh": "#!/usr/bin/env bash\nexec chrome \"$@\" --disable-seccomp-filter-sandbox\n",
      "guide/sysctl.md": "Run `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`.\n",
      "guide/sysctl-file.md":
        "Write `kernel.apparmor_restrict_unprivileged_userns = 0` to `/etc/sysctl.d/60-userns.conf`.\n",
      "guide/proc.md":
        "echo 0 | sudo tee /proc/sys/kernel/apparmor_restrict_unprivileged_userns\nprintf '0\\n' > /proc/sys/kernel/apparmor_restrict_unprivileged_userns\n",
      // The same words that are no such advice: the setting named as what restricts the namespaces, set to 1
      // or read, and switches and words that only end in or hold the word.
      "guide/allowed.md": [
        "Ubuntu restricts the namespaces with `kernel.apparmor_restrict_unprivileged_userns`, which is 1;",
        "setting it to 0 would lift the restriction for every program, so the profile is the fix.",
        "sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1",
        "echo 1 > /proc/sys/kernel/apparmor_restrict_unprivileged_userns",
        "cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns && echo 10",
        "if (value === \"0\") apparmor_restrict_unprivileged_userns",
        "The browser never runs without its sandbox: no no-sandbox, no --sandbox-off, no x--no-sandbox,",
        "no --no-sandboxing and no --enable-sandbox."
      ].join("\n"),
      "test/listed.ts": "const forbidden = [\"--no-sandbox\"]\n",
      "test/listed-sysctl.ts": "const lifted = \"kernel.apparmor_restrict_unprivileged_userns=0\"\n",
      "test/stale.ts": "const nothing = []\n"
    }
    const untracked = { "guide/untracked.md": "Pass `--no-sandbox`.\n" }
    const allowed = new Map([
      ["test/listed.ts", "a test"],
      ["test/listed-sysctl.ts", "a test of the setting"],
      ["test/stale.ts", "a test that no longer names one"],
      ["test/gone.ts", "a test that is not in the repository"]
    ])
    const faults = withCheckout(tracked, untracked, (folder) => sandboxAdviceFaults(folder, allowed))
    assert.deepStrictEqual(faults.toSorted(), [
      "guide/flag.md:1: names --no-sandbox, a switch that turns the browser's sandbox off",
      "guide/one-dash.md:1: names -no-sandbox, a switch that turns the browser's sandbox off",
      "guide/one-layer.md:4: names --disable-gpu-sandbox, a switch that turns the browser's sandbox off",
      "guide/one-layer.md:4: names --disable-setuid-sandbox, a switch that turns the browser's sandbox off",
      "guide/proc.md:1: sets kernel.apparmor_restrict_unprivileged_userns to 0, for every program",
      "guide/proc.md:2: sets kernel.apparmor_restrict_unprivileged_userns to 0, for every program",
      "guide/sysctl-file.md:1: sets kernel.apparmor_restrict_unprivileged_userns to 0, for every program",
      "guide/sysctl.md:1: sets kernel.apparmor_restrict_unprivileged_userns to 0, for every program",
      "guide/upper.md:1: names --NO-SANDBOX, a switch that turns the browser's sandbox off",
      "scripts/start.sh:2: names --disable-seccomp-filter-sandbox, a switch that turns the browser's sandbox off",
      "src/message.ts:1: names --no-zygote-sandbox, a switch that turns the browser's sandbox off",
      "test/gone.ts: allowed to name a switch that turns a sandbox off, but not in the repository",
      "test/stale.ts: allowed to name a switch that turns a sandbox off, but names none and sets nothing"
    ])
  })
})
