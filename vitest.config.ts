// SPDX-License-Identifier: AGPL-3.0-only
import { defineConfig } from "vitest/config"
import type { InlineConfig, ProjectConfig } from "vitest/node"

// Every project runs tests/ErrorEquality.ts first, so that chai's deep
// equality compares an Error's fields, not its name and message alone.
const setupFiles = ["tests/ErrorEquality.ts"]

// Vitest's project type omits passWithNoTests, but each project's runner reads
// it for empty files and suites. Allow only that extra option on the project.
const integrationTest = {
  name: "integration",
  setupFiles,
  include: ["{apps,packages}/*/test/**/*.integration.test.ts"],
  passWithNoTests: true,
  testTimeout: 120_000,
  hookTimeout: 120_000,
  // Six files at once, so that the suite's peak stays about 3 GiB under the
  // 12,288 MiB that CI's memory check allows, as the Persona project's does.
  // Without the results of an earlier run, Vitest starts the largest files
  // first, and most of those are the Fetcher's, each with a browser of its own.
  // Measured on 2026-11-21 and 23 in containers of CI's runner image with a
  // runner's limits, against a release build, as the check counts it, less page
  // cache: every file at once, Vitest's default on a CI runner's 96 threads,
  // held 12,635 and 12,787 MiB and took 151 s on a quiet machine; eight at once
  // held 9,133 to 10,120 MiB in 198 to 201 s in four runs; seven, 8,356 to 9,477
  // MiB in 219 to 223 s in twenty; six, 8,513 to 8,952 MiB in 252 to 271 s in
  // four. A worker count of its own needs a group of its own: Vitest refuses
  // projects with different worker counts in one group.
  maxWorkers: 6,
  sequence: { groupOrder: 4 }
} satisfies ProjectConfig & Pick<InlineConfig, "passWithNoTests">

// Unit tests run anywhere. Integration tests use what the machine has: a real
// browser named by XRIO_BROWSER_PATH, or the location database named by
// XRIO_LOCATION_DATABASE; each is skipped without its variable. Those of the
// job queue need neither: they run Engine processes and always run. The
// browser is a build of Xrio Browser or, on a machine without one, Chrome for
// Testing of the same version, which
// packages/engine/tools/fetch-chrome-for-testing.sh downloads. The Fetcher's
// case of a renderer's crash runs on Chrome for Testing named by
// XRIO_REFERENCE_PATH, as CI names it, or else on XRIO_BROWSER_PATH unless
// that is Xrio Browser, which refuses the V8 heap limit the case needs. Chrome for Testing applies Chromium's field-trial testing
// configuration, which Xrio Browser's build leaves out. In runs on a Mac on
// 2026-10-16, the integration tests that run there gave the same results with
// it and without it; to rule it out for a failure, set XRIO_BROWSER_PATH to a
// wrapper that runs Chrome for Testing with --disable-field-trial-config. On
// Linux, a browser other than Xrio Browser cannot start its GPU sandbox, and
// the driver's switches then leave it no WebGL, so the headed test, which
// expects WebGL, runs in Xrio Browser alone there; so do the driver's tests
// of what only Xrio Browser does on Linux: its core size limit, its crash
// dumps, and a Session's storage on disk, with its downloads in it. Each
// file asks the browser whether it is Xrio Browser
// (packages/driver/test/XrioBrowser.ts). Tests of browsers with windows run
// on Linux with Xvfb on the PATH. Parity tests check Xrio Browser's patches, so
// they need a build of Xrio Browser in XRIO_BROWSER_PATH: they fail without
// it, and other browsers fail them. Persona tests check what Xrio Browser
// applies of a Session's Persona; each surface's tests run once the browser
// implements it (tests/persona/implemented.ts), on a host whose browser reports
// at least 10 processors and memory bucket 16, and that has no Bluetooth
// adapter, since a BrowserContext without a Persona gives the host's WebAuthn
// answers and the tests expect those of a host without one. The parity harness
// compares Xrio Browser with Chrome for Testing of the same version, named by
// XRIO_REFERENCE_PATH, in a network namespace with loopback alone
// (tests/reference/isolated.sh). The leak tests and the check that the
// browser contacts no host but its pages' run on Linux, each in a network
// namespace of its own from tests/leaks/network.sh, against the build of
// Xrio Browser in XRIO_BROWSER_PATH; with XRIO_NETLOG_DIR, the check keeps
// each browser's NetLog there, which CI does not set, since a NetLog holds
// the machine's DNS settings. CI runs every project, against the build of
// Xrio Browser staged on the build server. With XRIO_BROWSER_LOG_DIR,
// the parity and Persona tests keep each browser's stderr there, for CI's
// check of native assertions. XRIO_BROWSER_VARIANT names the build's variant,
// dcheck or asan: that check's own tests follow it, as do the parity tests'
// scheduling and install-prompt control, the driver's crash-dump case, and the
// Engine's timed integration cases, which give the browser three times as
// long under ASan.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          setupFiles,
          include: [
            "{apps,packages}/*/test/**/*.test.ts",
            "tests/*.unit.test.ts",
            "tests/{reference,persona,leaks}/**/*.unit.test.ts",
            "lint/**/*.test.ts"
          ],
          exclude: ["**/*.integration.test.ts", "**/*.ratio.test.ts", "**/node_modules/**"]
        }
      },
      {
        test: {
          // Tests that bound a ratio of two processor times, each guarding a
          // fix whose code was several times slower. They run after the unit
          // tests, in a group of their own after the parity and Persona
          // projects' groups and before the integration project's, one file at
          // a time, so that nothing of the suite runs beside them; Vitest still
          // takes the reference and leak projects, whose files run one at a
          // time, after every group. In the suite, the cache's look once took
          // about five times its usual processor time, where alone, quiet or
          // beside a busy machine, it never did.
          // The group is its own, since Vitest refuses projects with different
          // worker counts in one group.
          name: "ratios",
          setupFiles,
          include: ["{apps,packages}/*/test/**/*.ratio.test.ts"],
          sequence: { groupOrder: 3 },
          fileParallelism: false
        }
      },
      {
        test: integrationTest
      },
      {
        test: {
          name: "parity",
          setupFiles,
          include: ["tests/parity/**/*.test.ts"],
          // Twelve files at once: the tests mostly wait on their browsers'
          // timers. Measured on 2026-10-10 in containers of CI's runner image
          // with eight CPUs each, as CI's runners then had, and concurrent
          // waits in six files: five consecutive passing release runs, each
          // in a fresh repository and pnpm store with no DCHECK run beside
          // it, took 146.91, 147.09, 147.58, 146.63 and 147.10 seconds. One run
          // of release and DCHECK side by side, as on CI's two runners then,
          // took 82.26 and 108.30 seconds, respectively. The release runs alone
          // were about 65 seconds slower than that run's release side and that
          // period's CI release runs; the cause was not investigated. Twelve is
          // kept as measured; these runs do not prove general reliability.
          // More workers without a CPU limit are unmeasured.
          // Vitest runs projects with different worker counts in separate
          // groups, so a run of several projects takes this one after the
          // unit project, then Persona's group, the ratios project's and the
          // integration project's, each of its own, and last the reference and
          // leak projects, whose files run one at a time.
          maxWorkers: 12,
          sequence: { groupOrder: 1 },
          testTimeout: 120_000,
          hookTimeout: 120_000
        }
      },
      {
        test: {
          name: "reference",
          setupFiles,
          include: ["tests/reference/**/*.test.ts"],
          exclude: ["tests/reference/**/*.unit.test.ts", "**/node_modules/**"],
          // One file at a time: the harness reads its browsers one at a time,
          // so that no browser's work slows another's readings.
          fileParallelism: false,
          testTimeout: 300_000,
          hookTimeout: 120_000
        }
      },
      {
        test: {
          name: "leaks",
          setupFiles,
          include: ["tests/leaks/**/*.test.ts"],
          exclude: ["tests/leaks/**/*.unit.test.ts", "tests/leaks/PhoneHome.test.ts", "**/node_modules/**"],
          // One file at a time: each counts the queries and multicast groups
          // of the whole namespace, which another file's browser would add to.
          fileParallelism: false,
          testTimeout: 300_000,
          hookTimeout: 120_000
        }
      },
      {
        test: {
          // In a namespace of its own: it counts the queries, packets and
          // multicast groups of the whole namespace, which the leak tests'
          // controls would add to.
          name: "phone-home",
          setupFiles,
          include: ["tests/leaks/PhoneHome.test.ts"],
          testTimeout: 300_000,
          hookTimeout: 120_000
        }
      },
      {
        test: {
          name: "persona",
          setupFiles,
          include: ["tests/persona/**/*.test.ts"],
          exclude: ["tests/persona/**/*.unit.test.ts", "**/node_modules/**"],
          // Four files at once, so that the suite's memory is bounded by its
          // four heaviest files, not by how many files it has. Each file runs
          // a browser of its own with several Sessions, and files running
          // together hold up to the sum of what each holds alone. Measured on
          // 2026-11-19 and 20, on a DCHECK build in containers of CI's runner
          // image, less page cache: every file at once, Vitest's default on a
          // CI runner's 96 threads, held 14,269 to 16,526 MiB, up to past the
          // runner's 16,384 MiB limit, which once ended a CI job; the four
          // heaviest files' peaks alone, each the higher of two runs, add up
          // to 11,982 MiB; four at once held 6,879 to 9,284 MiB. The suite
          // took 137 to 142 seconds at four and 154 at every file, since its
          // longest file takes about 140 by itself. A worker count of its own
          // needs a group of its own: Vitest refuses projects with different
          // worker counts in one group.
          maxWorkers: 4,
          sequence: { groupOrder: 2 },
          testTimeout: 120_000,
          hookTimeout: 120_000
        }
      }
    ]
  }
})
