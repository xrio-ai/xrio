// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The ASan runner keeps two parity files running but budgets memory for one
 * test at a time within each file. Release and DCHECK runs let a file's tests
 * run concurrently.
 */
export const concurrentTestsForVariant = (variant: string | undefined) => variant !== "asan"

/** The current browser variant's in-file parity scheduling. */
export const concurrentTests = concurrentTestsForVariant(process.env["XRIO_BROWSER_VARIANT"])

/**
 * A GitHub-hosted Windows runner: two threads and WARP, Microsoft's software
 * GPU, where the cases that time or count the browser's own work read noise.
 * Each case skipped here says what it read there.
 */
export const hostedWindows = process.platform === "win32" && process.env["RUNNER_ENVIRONMENT"] === "github-hosted"
