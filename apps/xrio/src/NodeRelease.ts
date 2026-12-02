// SPDX-License-Identifier: AGPL-3.0-only
import { Config, Context, Effect, Option, Schema } from "effect"
import { createRequire } from "node:module"
import semver from "semver"
import { unsupportedNode } from "./ExitCode.ts"
import { endWith } from "./Output.ts"

/**
 * The range of Node releases this package's manifest declares, in its
 * `engines.node`, as a package manager reads it: the one place the range is
 * written for the `xrio` command, so that the check and the warning a package
 * manager gives at install read the same range. None when the manifest holds
 * none.
 */
export const declaredRange: Option.Option<string> = Schema.decodeUnknownOption(
  Schema.Struct({ engines: Schema.Struct({ node: Schema.String }) })
)(createRequire(import.meta.url)("../package.json")).pipe(Option.map((manifest) => manifest.engines.node))

/** The running Node's version, as `process.versions.node` gives it, such as `26.13.1`; a test gives another. */
export const NodeVersion = Context.Reference<string>("xrio/xrio/NodeVersion", {
  defaultValue: () => process.versions.node
})

/**
 * The variable that lets `xrio` run on a Node release outside the declared
 * range: a boolean as Effect's `Config.Boolean` reads one, `true`, `yes`,
 * `on`, `y` or `1`.
 */
export const skipVariable = "XRIO_SKIP_NODE_CHECK"

/** What goes wrong on a release outside the range, in a sentence, with no backslash, which standard error doubles. */
const reason = "JSON.parse can read a key written as one escaped character as a backslash, which gives wrong data and "
  + "no error"

/**
 * Why `xrio` refuses to run on Node `version`, against `range`, the declared
 * one: none when the range takes the version in. A prerelease is compared by
 * its place among versions, just before its release, rather than left out of
 * every range, as semver leaves one out by default: a nightly build of a
 * release later than the range's first is taken in, and a prerelease of
 * the first release with the fix, a nightly or a release candidate, which
 * may lack it, is not. A range that is none,
 * empty, which semver reads as every version, or that cannot be read, takes
 * in no version, so that a manifest that lost its range refuses rather than
 * lets every release through.
 */
export const refusalOf = (version: string, range: Option.Option<string>): Option.Option<string> => {
  const readable = Option.filter(range, (text) => text.trim() !== "" && semver.validRange(text) !== null)
  if (Option.isSome(readable) && semver.satisfies(version, readable.value, { includePrerelease: true })) {
    return Option.none()
  }
  return Option.some(Option.match(readable, {
    onNone: () =>
      `this package declares no range of Node releases that can be read, so it cannot tell whether Node ${version} `
      + `is one on which ${reason}. Set ${skipVariable}=true to run it anyway.`,
    onSome: (text) =>
      `Node ${version} is outside the range of releases this package declares, ${text}: on a release outside it, `
      + `${reason}. Run xrio on a release in the range, or set ${skipVariable}=true to run it on this one anyway.`
  }))
}

/**
 * Ends `xrio` with `unsupportedNode` before it does anything else, saying
 * why on standard error as its other messages are written, when the running
 * Node is outside the declared range and `XRIO_SKIP_NODE_CHECK` is not true.
 * It runs once, as `xrio` starts: an Engine `xrio` starts is an `xrio serve`
 * of its own, which runs it in its own process, and no request runs it. A
 * value of the variable that is no boolean skips nothing, and the refusal
 * names one that does.
 */
export const checkNodeRelease = Effect.fn("NodeRelease.check")(function*() {
  const refusal = refusalOf(yield* NodeVersion, declaredRange)
  const skipped = yield* Config.Boolean(skipVariable).pipe(Effect.orElseSucceed(() => false))
  return yield* Option.isSome(refusal) && !skipped ? endWith(refusal.value, unsupportedNode) : Effect.void
})
