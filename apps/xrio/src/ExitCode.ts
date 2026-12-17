// SPDX-License-Identifier: AGPL-3.0-only
import { Runtime, Schema } from "effect"
import { ErrorType } from "xrio-contract"

/**
 * The code `xrio` exits with for each type of error, so that a
 * script can tell failures apart. Success is 0. No code changes its number,
 * since scripts test for them; 11 was the code of an error type the contract
 * no longer has, and stays unassigned, so that no other type takes it.
 */
export const exitCodes: { readonly [Type in ErrorType]: number } = {
  internal: 1,
  invalid_request: 2,
  unauthorized: 4,
  forbidden_target: 5,
  not_found: 6,
  rate_limited: 7,
  blocked: 8,
  navigation_failed: 9,
  timeout: 10,
  action_failed: 12,
  engine_outdated: 15
}

const isErrorType = Schema.is(ErrorType)

/**
 * The code for an error of the wire type `type`, as a client reads one: its
 * own code, or an internal failure's for a type this `xrio` does not know,
 * from a newer Engine.
 */
export const exitCodeOf = (type: string): number => isErrorType(type) ? exitCodes[type] : exitCodes.internal

/** The command line could not be read: the same code as an invalid request. */
export const usageError = 2

/**
 * `xrio browser update` installed nothing, and the build `xrio` ran is kept:
 * the Persona library could not be read, so what this release runs cannot
 * be told; the release list could not be read; a newer build is one this
 * release is not made for; the list names no build this release runs where
 * it needs one, in place of a browser it is not made for, or where none is
 * installed for it; or the build could not be downloaded, verified or
 * installed. It is 1, the code of an internal failure too, as for any
 * command that fails for a reason of its own rather than the request's.
 */
export const notUpdated = 1

/**
 * `xrio browser install` did not make the build this release pins the
 * default, and every build and the default are as they were, with nothing
 * of the download left: this release pins no build of Xrio Browser, none for
 * this platform, or one it does not run; the pin, the Persona library or
 * the release list could not be read; the list gives no download of the
 * pinned build for this platform, or one whose SHA-256 is not the pin's; or
 * the build could not be downloaded, verified, installed or made the
 * default. It is 1, as for any command that fails for a reason of its own
 * rather than the request's.
 */
export const notInstalled = 1

/**
 * `xrio browser update` said what it did of the browser, or why it
 * installed nothing, or `xrio browser install` made the build this release
 * pins the default, and then did not fetch the location database its
 * release gives, where no setting names one: the release list cannot be
 * read, gives the build none, one that cannot be read, or, for the install,
 * one other than the pin's, or the database could not be downloaded,
 * verified or put in place. The database xrio read before, if any, is kept.
 * It is 1, so that a script that tests for the command's failure sees no
 * difference, but its own constant, since what it said of the browser
 * stands, a build installed among it.
 */
export const databaseNotFetched = 1

/**
 * `xrio update` did not update `xrio`: the npm registry, or the package of
 * its newest release, could not be read, which it says the reason of; the
 * newest release does not run on this Node; or it cannot tell how `xrio`
 * was installed, npm would need privileges this user lacks, or npm failed,
 * for which it says the commands to run. It changed nothing but where npm
 * failed, after the Engine was stopped. It is 1, as for any command that
 * fails for a reason of its own rather than the request's.
 */
export const packageNotUpdated = 1

/**
 * `xrio browser widevine download` or `copy` put no module in place: this
 * is not Linux x64, the browser's version cannot be told, the Widevine
 * folder cannot be made or used, the update server offers no module that
 * can be taken, no module can be copied from where the copy looks, or the
 * module could not be downloaded, verified, read or put in place. It is 1,
 * as for any command that fails for a reason of its own rather than the
 * request's. The download `xrio serve` makes as it starts, where it fails,
 * ends that command with `engineUnavailable` instead, as any start of the
 * Engine that fails does.
 */
export const widevineNotSupplied = 1

/**
 * `xrio` did not run: the Node release it was started on is outside the range
 * its package declares, and nothing said to run anyway (`NodeRelease.ts`).
 * It is 1, as for any command that fails for a reason of its own rather than
 * the request's.
 */
export const unsupportedNode = 1

/**
 * The Engine could not be had: in `xrio`'s own process, it could not start,
 * for its settings, its state directory, the browser, the location database or
 * the Proxy Source; a running Engine could not be reached, or did not answer.
 * For `xrio status` and `xrio stop`, the Engine that holds the state directory
 * was not found running, or whether one holds it could not be told, within the
 * wait; or, for `xrio stop`, the record's URL refused the request to stop,
 * whether the process runs or not, or gave no challenge for it, or the stop
 * could not be confirmed, no answer or not the Engine's coming from it, while
 * the process is not found ended, as one that still runs or one whose `/proc`
 * entry could not be read; or the Engine was not found ended within the wait;
 * or its files cannot be read; or it is in server mode on one address off
 * loopback, at no loopback URL, which neither command asks for its proof nor
 * to stop.
 */
export const engineUnavailable = 3

/** `xrio serve` found another Engine holding its state directory, and started none. */
export const engineRunning = 13

/**
 * `xrio status` or `xrio stop` found no `xrio serve` holding the state
 * directory's lock, or `xrio stop` found that the Engine's process ended
 * once no challenge for the stop came from its URL or the stop could not be
 * confirmed; an `xrio fetch` may still run an Engine of its own there.
 */
export const engineNotRunning = 14

/**
 * Ends `xrio` with a code, once what it had to say is written. The runtime
 * exits with the code, and reports nothing more.
 */
export class Exit extends Schema.TaggedError<Exit>()("Exit", { code: Schema.Int }) {
  override get [Runtime.errorExitCode]() {
    return this.code
  }
  override readonly [Runtime.errorReported] = false
}
