// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The ASan runner keeps two parity files running but budgets memory for one
 * test at a time within each file. Release and DCHECK runs let a file's tests
 * run concurrently.
 */
export const concurrentTestsForVariant = (variant: string | undefined) => variant !== "asan"

/** The current browser variant's in-file parity scheduling. */
export const concurrentTests = concurrentTestsForVariant(process.env["XRIO_BROWSER_VARIANT"])
