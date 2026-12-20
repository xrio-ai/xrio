// SPDX-License-Identifier: MIT
import { Schema } from "effect"
import { requestMetaAlone } from "./Common.ts"
import { cutAt, leftOut } from "./Cut.ts"
import { MaxAgeMs } from "./Fetch.ts"
import { described } from "./Field.ts"

/** The form of `EngineSettings` this contract gives: a later one changes it, so that no older client misreads it. */
export const engineSettingsForm = 1

/** The label each setting's digest is made under, ahead of the setting's key and its value (`EngineSettings`). */
export const settingsDigestLabel = "xrio-settings-digest-1"

/**
 * A setting's value whose text is not given: an HMAC-SHA-256, keyed with the
 * UTF-8 of the key file's key, of the UTF-8 of `settingsDigestLabel`, a 0
 * byte, the setting's key, a 0 byte, and the value as JSON with no
 * whitespace, every object's keys sorted by their UTF-16 code units, every
 * list in its order and text escaped as ECMAScript's `JSON.stringify`
 * escapes it, a lone surrogate among it as a `\u` escape of four lowercase
 * hexadecimal digits, in base64url with no padding.
 */
export const SettingDigest = Schema.Struct({
  digest: described(
    Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u)),
    "The HMAC-SHA-256 of the setting's key and value, keyed with the key file's key, in base64url"
  )
})
export type SettingDigest = typeof SettingDigest.Type

/** One setting's value as the Engine gives it: a number, a boolean, `null` when unset, or a digest of any other. */
export const SettingValue = Schema.Union([Schema.Null, Schema.Boolean, Schema.Finite, SettingDigest])
export type SettingValue = typeof SettingValue.Type

/**
 * The settings the Engine runs with, each by its key in `xrio.yaml`, dotted
 * for a nested one, as a flag, a variable, the config file or a default gave
 * it, with no path, URL or secret in them: a value that is or holds text is
 * given as its digest (`SettingDigest`), which only a holder of the key file's
 * key can make, so that a client of this machine can tell whether the Engine
 * runs with its own settings and learns nothing more.
 */
export const EngineSettings = Schema.Struct({
  form: described(Schema.Literal(engineSettingsForm), "The form of these settings: 1"),
  values: described(
    Schema.Record(Schema.String, SettingValue),
    "Each setting by its key in xrio.yaml: a number, a boolean, null when unset, or the digest of any other value"
  )
})
export type EngineSettings = typeof EngineSettings.Type

/** Four whole numbers of up to nine digits each, `BuildVersion`'s rule and the version in `BrowserProduct`. */
const buildVersionPattern = String.raw`(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8})){3}`

/**
 * A build's version, four whole numbers of up to nine digits each, as a
 * release list names a build and a browser reports its own: the one rule
 * for both, so that a build the release check warns of is one the Engine can
 * say it warns of. Wider than a Persona's `BrowserVersion`, since a release
 * list may name a build no Persona's version would; use `BrowserVersion` for
 * the version a Persona presents.
 */
export const BuildVersion = Schema.String.check(
  Schema.isPattern(new RegExp(`^${buildVersionPattern}$`, "u"), {
    message: "Expected a version of four whole numbers, such as 156.0.8078.80"
  })
)

/**
 * A build's identifier, as its archive gives it: 16 lowercase hexadecimal
 * digits, a hash of what the build was made from and of every other file its
 * archive holds, so that two builds of one version, or one build's archives
 * for two platforms, have identifiers of their own.
 */
export const BuildIdentifier = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{16}$/u, { message: "Expected a build identifier of 16 lowercase hexadecimal digits" })
)

/**
 * A browser's product of the usual form, a name of letters and digits, a
 * slash and its version (`BuildVersion`), such as
 * `HeadlessChrome/156.0.8078.80`: so that it holds no path.
 */
export const BrowserProduct = Schema.String.check(
  Schema.isPattern(new RegExp(`^[A-Za-z][A-Za-z0-9]{0,63}/${buildVersionPattern}$`, "u"), {
    message: "Expected a browser's product, a name, a slash and a version, such as HeadlessChrome/156.0.8078.80"
  })
)

/**
 * The browser the Engine runs, as it says of itself once started: the
 * browser its Session Pool started first, its headless one, which the
 * release check compares with, so that the two name one browser. A later
 * browser of the pool, of another version or another build of its version,
 * as after its file, or a link to it, was changed under a running Engine,
 * is not named, nor compared by the release check. Its product and version
 * are given only where the browser reports a product of the usual form
 * (`BrowserProduct`), since a browser can report anything as its product,
 * and whether it is Xrio Browser always. Nothing of the file it was started
 * from, which is a path.
 */
export const EngineBrowser = Schema.Struct({
  product: Schema.optionalKey(
    described(BrowserProduct, "The browser's product as it reports it, such as HeadlessChrome/156.0.8078.80")
  ),
  version: Schema.optionalKey(
    described(BuildVersion, "The browser's version, its product after the name, such as 156.0.8078.80")
  ),
  xrioBrowser: described(Schema.Boolean, "Whether the browser is Xrio Browser")
})
export type EngineBrowser = typeof EngineBrowser.Type

/**
 * What the Engine's release check has found, as the Engine warns of it:
 * `off` where the check is off, the browser is not Xrio Browser, or it does
 * not report its version as four whole numbers (`BuildVersion`), `notRead`
 * before any read of the release list is known, `current` where the list
 * read names no build to warn of, `newer` with a build newer than the
 * browser and the warning the Engine logs, and `notMadeFor`, for a browser
 * this release of `xrio` is not made for, with a build it is made for that
 * is not newer, and that warning. A warning names builds and the release
 * of `xrio` they need, and nothing of the machine.
 */
export const ReleaseCheckState = Schema.Union([
  Schema.Struct({
    state: described(
      Schema.Literal("off"),
      "The check is off, the browser is not Xrio Browser, or it does not report its version as four whole numbers"
    )
  }),
  Schema.Struct({
    state: described(Schema.Literal("notRead"), "The check is on, and no read of the release list is known yet")
  }),
  Schema.Struct({
    state: described(Schema.Literal("current"), "The release list read names no build to warn of")
  }),
  Schema.Struct({
    state: described(Schema.Literal("newer"), "The release list read names a security build newer than the browser"),
    version: described(BuildVersion, "The build the warning names first"),
    warning: described(Schema.String, "The warning the Engine logs")
  }),
  Schema.Struct({
    state: described(
      Schema.Literal("notMadeFor"),
      "The browser is one this release of xrio is not made for, and the release list read names a security build it "
        + "is made for, which is not newer"
    ),
    version: described(BuildVersion, "The build the warning names"),
    warning: described(Schema.String, "The warning the Engine logs")
  })
])
export type ReleaseCheckState = typeof ReleaseCheckState.Type

/**
 * The build of Xrio Browser that `autoUpdate` made the default in the
 * browser directory the Engine's settings name, as the default file says
 * while it is the default: its version, its build's identifier and when it
 * was made the default, whatever the release check says since and whichever
 * Engine made it, so that a browser replaced with nobody asking can be
 * found afterwards. Only an Engine started on the build this release runs
 * by default, with no setting naming its browser, gives it: one whose
 * browser a setting names installs nothing, and may run a build other than
 * the default. Once another build is made the default, as
 * by hand, it is not given: the default is then the user's own doing.
 * Nothing of the machine, as the build's path, is given.
 */
export const AutoUpdateInstall = Schema.Struct({
  version: described(BuildVersion, "The build's version, such as 156.0.8078.95"),
  build: described(BuildIdentifier, "The build's identifier, 16 lowercase hexadecimal digits"),
  installedAt: described(Schema.DateTimeUtcFromString, "When autoUpdate made it the default")
})
export type AutoUpdateInstall = typeof AutoUpdateInstall.Type

/**
 * What the last browser check found (`BrowserCheck`): `answered` when the
 * browser and its network service, the process that loads every Session's
 * pages, both answered; `grown` when the browser had grown past its memory
 * limit, so that it takes no new Sessions; `unanswered` when the browser did
 * not answer, and `networkServiceUnanswered` when its network service did
 * not, either way replaced at once, so that the next request starts a new
 * one; and `disconnected` when its connection had closed.
 */
export const browserCheckResults = [
  "answered",
  "grown",
  "unanswered",
  "networkServiceUnanswered",
  "disconnected"
] as const

/**
 * The last check of a browser the Engine started: the one it runs every
 * `checkIntervalMs`, or one a request asked for when its page got no
 * answer at all. It is as old as `at` says: a browser that stopped
 * answering after it is found by the next check, or by the next request
 * that gets no answer.
 */
export const BrowserCheck = Schema.Struct({
  at: described(Schema.DateTimeUtcFromString, "When the check ended"),
  browser: described(Schema.Literals(["headless", "headed"]), "Which of the Engine's two browsers it checked"),
  result: described(
    Schema.Literals(browserCheckResults),
    "What it found: answered; grown, past the memory limit, so that the browser takes no new Sessions; unanswered "
      + "or networkServiceUnanswered, when the browser or its network service did not answer, the browser replaced "
      + "at once; or disconnected"
  )
})
export type BrowserCheck = typeof BrowserCheck.Type

/** The most lines `EngineDescription`'s `startWarnings` gives. */
export const maxStartWarnings = 16

/**
 * The most characters of each line of `startWarnings`, as JavaScript counts
 * a string's length, its cut's mark among them: so that the most lines, each
 * of characters JSON writes as six-byte escapes, take 48,000 bytes, and a
 * description that holds them stays within the 64 KiB a client reads of it.
 */
export const maxStartWarningLength = 500

/**
 * The warnings the Engine gave as it started of what it found for its
 * browsers to load and did not load, as `EngineDescription` gives them: at most `maxStartWarnings`, each at most
 * `maxStartWarningLength` characters.
 */
export const StartWarnings = Schema.Array(Schema.String.check(Schema.isMaxLength(maxStartWarningLength))).check(
  Schema.isMaxLength(maxStartWarnings)
)

/** The characters kept of a line `startWarningsOf` cuts, leaving room for its mark (`leftOut`). */
const keptOfCutLine = maxStartWarningLength - 64

/**
 * `lines`, the warnings an Engine gave as it started of what it did not
 * load (`StartWarnings`), held to
 * `StartWarnings`' bounds: each line longer than `maxStartWarningLength`
 * cut, with the mark that says how much was left out; and past
 * `maxStartWarnings`, the lines after the first `maxStartWarnings - 1`
 * given as one that says how many were left out.
 */
export const startWarningsOf = (lines: ReadonlyArray<string>): ReadonlyArray<string> => {
  const cut = lines.map((line) => {
    if (line.length <= maxStartWarningLength) return line
    const { kept, left } = cutAt(line, keptOfCutLine)
    return `${kept} ${leftOut(left)}`
  })
  if (cut.length <= maxStartWarnings) return cut
  const left = cut.length - (maxStartWarnings - 1)
  return [...cut.slice(0, maxStartWarnings - 1), `[cut: ${left.toLocaleString("en-US")} more warnings left out]`]
}

/** What the Engine says of itself, `GET /v1/engine`'s answer. */
export const EngineDescription = Schema.Struct({
  version: Schema.optionalKey(
    described(
      Schema.String,
      "The release of xrio the Engine runs, as xrio --version gives it, so that a client can tell an Engine of another "
        + "release from its own; absent from an Engine older than this field"
    )
  ),
  startedByClient: Schema.optionalKey(
    described(
      Schema.Boolean,
      "Whether a client started the Engine in the background, as xrio fetch does when none runs on its state "
        + "directory, rather than xrio serve run by a person or a service, so that a client of another release may "
        + "stop it and start its own; absent from an Engine older than this field"
    )
  ),
  logLevel: Schema.optionalKey(
    described(
      Schema.String,
      "The lowest level of the log lines the Engine writes, as xrio serve's --log-level names it, such as warn, so "
        + "that one a client starts in its place writes the same; absent from an Engine older than this field"
    )
  ),
  agentMaxAgeMs: Schema.optionalKey(
    described(
      MaxAgeMs,
      "How old, in milliseconds, a cached result may be for a Fetch an agent asks for, through the MCP server's fetch "
        + "tool or xrio fetch, that gives no maxAgeMs; absent where the Engine's own maxAge setting is set, which is then "
        + "the default for every request that gives no maxAgeMs, through any interface. A request's own maxAgeMs, 0 "
        + "included, wins over either"
    )
  ),
  browser: described(
    EngineBrowser,
    "The browser the Engine started first, its headless one, which the release check compares with"
  ),
  releaseCheck: described(ReleaseCheckState, "What the Engine's release check has found"),
  lastBrowserCheck: Schema.optionalKey(
    described(
      BrowserCheck,
      "The last check of a browser the Engine started, given once one has run: whether the browser and its network "
        + "service answered, as old as its time says"
    )
  ),
  lastAutoUpdate: Schema.optionalKey(
    described(
      AutoUpdateInstall,
      "The build autoUpdate made the default in the browser directory the Engine's settings name, given while it is "
        + "the default, and only by an Engine started on the build this release runs by default, with no setting "
        + "naming its browser, the one case in which autoUpdate installs: once another build is made the default, as "
        + "by hand, it is not given"
    )
  ),
  settings: Schema.optionalKey(
    described(
      EngineSettings,
      "The settings the Engine runs with, given only to a request on a loopback address that carries the key file's key"
    )
  ),
  startWarnings: Schema.optionalKey(
    described(
      StartWarnings,
      "The warnings the Engine gave as it started of what it found for its browsers to load and did not load, each a "
        + "sentence for a person that says why, in the order it gave them, given only to a request on a loopback address that carries the key file's key, since a line may name a path "
        + `of the Engine's machine, and absent where there were none: at most ${maxStartWarnings} lines, each at most `
        + `${maxStartWarningLength.toLocaleString("en-US")} characters, a longer one cut with a mark that says how `
        + "many characters were left out, and more lines given as one that says how many were left out"
    )
  )
})
export type EngineDescription = typeof EngineDescription.Type

/** The answer to `GET /v1/engine`: what the Engine says of itself in `data`, and in `meta` the request's id alone. */
export const EngineDescriptionResponse = Schema.Struct({
  data: described(EngineDescription, "What the Engine says of itself"),
  meta: requestMetaAlone
})
export type EngineDescriptionResponse = typeof EngineDescriptionResponse.Type
