// SPDX-License-Identifier: AGPL-3.0-only

// The system's error codes as Node gives them on a failed call of `node:fs`
// or another module of its own, read in one place, so that what counts as
// gone, an entry that is not there, and what counts as there already, where
// an entry was to be made, are each said once in the Engine (`isMissing`
// has its one copy in the contract).

/** The system's error code of `cause`, a failure of a call to the system, when it has one, as `ENOENT`. */
export const codeOf = (cause: unknown) =>
  cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : undefined

/** Whether `cause` is Node's error with the system's error `code`. */
export const hasCode = (cause: unknown, code: string): boolean => codeOf(cause) === code

/**
 * Whether `cause` is Node's error for an entry that is not there (`ENOENT`),
 * and no other. The contract's read on Windows asks the same by a copy of
 * its own, since an MIT package imports nothing of the Engine's, and a
 * change to one is made to both.
 */
export const isMissing = (cause: unknown): boolean => hasCode(cause, "ENOENT")

/** Whether `cause` is Node's error for an entry that is there already, where one was to be made (`EEXIST`). */
export const isThereAlready = (cause: unknown): boolean => hasCode(cause, "EEXIST")
