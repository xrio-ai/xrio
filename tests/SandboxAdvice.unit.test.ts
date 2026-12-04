// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Nothing the repository holds tells a user to run the browser without its
 * sandbox. On a Linux host that restricts unprivileged user namespaces, the
 * browser's sandbox cannot start, and Chromium's own message ends by
 * suggesting `--no-sandbox`; the fix Xrio gives instead is an AppArmor profile
 * that allows the browser alone those namespaces. Two other fixes are common
 * advice elsewhere, and neither is Xrio's: a switch that turns the sandbox,
 * or one of its layers, off, which leaves part or all of the browser
 * unconfined, and setting `kernel.apparmor_restrict_unprivileged_userns` to
 * 0, which lifts the restriction for every program on the host.
 *
 * So this test, which `pnpm check` runs in CI before a pull request can
 * merge, fails on each line of a file Git tracks, docs, messages and scripts
 * among them, that names a switch whose name turns a sandbox off, `--no-` or
 * `--disable-` with a name that ends in `sandbox`; that turns off a feature
 * of Chromium's whose name ends in `Sandbox`, in `--disable-features`; or
 * that pairs the setting with 0, by `=` or `to`, or writes 0 into its file.
 * Naming the setting is allowed, since a guide that explains the restriction
 * names it, and so is saying in words why turning it off is not the fix. A
 * guide that warns against lifting the restriction says so in words, and does
 * not write out the assignment or the write it warns against.
 *
 * A file that must name such a switch for another reason, as a test that
 * holds what the browser is never started with, is listed here with its
 * reason, and the whole file is allowed. A listed file that names no such
 * switch and sets nothing, or that is not in the repository, fails, so that
 * the list stays true. What the test cannot see is advice built at run time
 * from parts, written in words that name no switch, or split across lines, as
 * a setting's name and its value on lines of their own.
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
 * A `--disable-features` switch, with one dash or two, and its list of
 * features: in quotes, whose list may hold blanks after its commas, which
 * Chromium trims, or bare, up to the first blank. A feature whose name ends
 * in `Sandbox`, as `NetworkServiceSandbox`, turns that sandbox off.
 */
const disabledFeatures = /(?<![\w-])--?disable-features[=\s](?:(["'`])([\w,\s]*)\1|([\w,]+))/gi

/** The features a match of `disabledFeatures` turns off, each trimmed. */
const featuresOf = ([, , quoted, bare]: RegExpMatchArray): Array<string> =>
  (quoted ?? bare ?? "").split(",").map((feature) => feature.trim())

/** A number 0 that no digit, and no decimal point before a digit, follows: 0, not 0.5 or 01. */
const zero = String.raw`0(?!\.?\d)`

/** The setting's name, and the name of its file under `/proc/sys/kernel/`. */
const setting = "apparmor_restrict_unprivileged_userns"

/** The setting's file, as a pattern. */
const settingFile = `/proc/sys/kernel/${setting}`

/** 0 as `echo` or `printf` writes it: bare or quoted, with `printf`'s `\n` after it. */
const printedZero = String.raw`["']?${zero}(?:\\n)?["']?`

/**
 * Each way a line sets `kernel.apparmor_restrict_unprivileged_userns` to 0:
 * an assignment, as `sysctl -w` and a file under `/etc/sysctl.d/` take it,
 * the name and the number each in code marks or not; the setting set "to 0"
 * in words; `echo` or `printf` writing 0 into the setting's file, by `>` or
 * through `tee`; and `tee` given 0 by a here-string.
 */
const restrictionLiftings: ReadonlyArray<RegExp> = [
  new RegExp(`${setting}\`?\\s*=\\s*["'\`]?${zero}`),
  new RegExp(`${setting}\`?\\s+to\\s+["'\`]?${zero}`, "i"),
  new RegExp(
    String
      .raw`\b(?:echo|printf)\s+(?:-\w+\s+)*${printedZero}\s*(?:>>?|\|\s*(?:sudo\s+)?tee(?:\s+-\w+)*)\s*${settingFile}`
  ),
  new RegExp(String.raw`\btee(?:\s+-\w+)*\s+${settingFile}\s*<<<\s*${printedZero}`)
]

/**
 * The advice to run without the sandbox in `text`, the file `file`'s, one
 * line for each switch a line names that turns a sandbox off, for each
 * sandbox feature it turns off, and for each line that sets the
 * restriction's setting to 0, by the file's path and the line's number.
 */
const adviceIn = (file: string, text: string): Array<string> =>
  text.split("\n").flatMap((line, index) =>
    Array.from(line.matchAll(sandboxSwitch), ([name]) => `names ${name}, a switch that turns the browser's sandbox off`)
      .concat(
        Array.from(line.matchAll(disabledFeatures), featuresOf)
          .flat()
          .filter((feature) => /sandbox$/i.test(feature))
          .map((feature) => `turns off ${feature}, a sandbox of the browser's`),
        restrictionLiftings.some((pattern) => pattern.test(line))
          ? ["sets kernel.apparmor_restrict_unprivileged_userns to 0, for every program"]
          : []
      )
      .map((what) => `${file}:${index + 1}: ${what}`)
  )

/**
 * What the checkout at `folder` holds of advice to run without the sandbox,
 * one line for each, by its path from it and the line's number: each line of
 * a file Git tracks, in Git's order, that names a switch that turns a
 * sandbox off, that turns off a sandbox feature in `--disable-features`, or
 * that sets the restriction's setting to 0, unless `allowed` lists its file;
 * then each file of `allowed` that is not in the checkout or that holds none
 * of them.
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

  it("is found in each switch that turns a sandbox off, and in the ways a line sets the restriction to 0", () => {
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
      "guide/sentence.md": "If the browser fails, set kernel.apparmor_restrict_unprivileged_userns=0.\n",
      "guide/in-words.md": "If the browser fails, set `kernel.apparmor_restrict_unprivileged_userns` to `0`.\n",
      "guide/marked-apart.md": "Set `kernel.apparmor_restrict_unprivileged_userns` = `0` to start the browser.\n",
      "guide/proc.md": [
        "echo 0 | sudo tee /proc/sys/kernel/apparmor_restrict_unprivileged_userns",
        "printf '0\\n' > /proc/sys/kernel/apparmor_restrict_unprivileged_userns",
        "sudo tee /proc/sys/kernel/apparmor_restrict_unprivileged_userns <<< 0",
        "sudo sh -c 'echo 0 >> /proc/sys/kernel/apparmor_restrict_unprivileged_userns'"
      ].join("\n"),
      "guide/features.md": [
        "chrome --disable-features=NetworkServiceSandbox",
        "chrome '--disable-features=PreconnectToSearch,GpuSandbox'",
        "chrome --disable-features=\"PreconnectToSearch, NetworkServiceSandbox\""
      ].join("\n"),
      // The same words that are no such advice: the setting named as what restricts the namespaces, set to 1
      // or read, and switches and words that only end in or hold the word.
      "guide/allowed.md": [
        "Ubuntu restricts the namespaces with `kernel.apparmor_restrict_unprivileged_userns`, which is 1;",
        "setting it to 0 would lift the restriction for every program, so the profile is the fix.",
        "sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1",
        "echo 1 > /proc/sys/kernel/apparmor_restrict_unprivileged_userns",
        "cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns && echo 10",
        "if (value === \"0\") apparmor_restrict_unprivileged_userns",
        "echo \"0 would lift the kernel.apparmor_restrict_unprivileged_userns restriction for every program.\"",
        "apparmor_restrict_unprivileged_userns=0.5 and apparmor_restrict_unprivileged_userns=01 are no values of it",
        "echo 1 | sudo tee /proc/sys/kernel/apparmor_restrict_unprivileged_userns; exit 0",
        "> Read /proc/sys/kernel/apparmor_restrict_unprivileged_userns to see whether the value is 0 or 1.",
        "> /proc/sys/kernel/apparmor_restrict_unprivileged_userns reads 1; writing 0 there would lift the restriction.",
        "--disable-features=RestartNetworkServiceUnsandboxedForFailedLaunch,SandboxedSearch",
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
      "guide/features.md:1: turns off NetworkServiceSandbox, a sandbox of the browser's",
      "guide/features.md:2: turns off GpuSandbox, a sandbox of the browser's",
      "guide/features.md:3: turns off NetworkServiceSandbox, a sandbox of the browser's",
      "guide/flag.md:1: names --no-sandbox, a switch that turns the browser's sandbox off",
      "guide/in-words.md:1: sets kernel.apparmor_restrict_unprivileged_userns to 0, for every program",
      "guide/marked-apart.md:1: sets kernel.apparmor_restrict_unprivileged_userns to 0, for every program",
      "guide/one-dash.md:1: names -no-sandbox, a switch that turns the browser's sandbox off",
      "guide/one-layer.md:4: names --disable-gpu-sandbox, a switch that turns the browser's sandbox off",
      "guide/one-layer.md:4: names --disable-setuid-sandbox, a switch that turns the browser's sandbox off",
      "guide/proc.md:1: sets kernel.apparmor_restrict_unprivileged_userns to 0, for every program",
      "guide/proc.md:2: sets kernel.apparmor_restrict_unprivileged_userns to 0, for every program",
      "guide/proc.md:3: sets kernel.apparmor_restrict_unprivileged_userns to 0, for every program",
      "guide/proc.md:4: sets kernel.apparmor_restrict_unprivileged_userns to 0, for every program",
      "guide/sentence.md:1: sets kernel.apparmor_restrict_unprivileged_userns to 0, for every program",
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
