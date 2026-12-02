// SPDX-License-Identifier: AGPL-3.0-only
import {
  discoveryFields,
  DiscoveryScope,
  discoveryScopeByDefault,
  maxDiscoveryRuleLength,
  maxDiscoveryRules
} from "@xrio/contract"
import { Redacted } from "effect"
import { type Command, Flag } from "effect/cli"
import { fieldWhenGiven } from "./RequestFlags.ts"

// The flags of a discovery's rules, which `xrio map` and `xrio crawl` take alike, as their requests take the
// contract's one definition of them: which found URLs are taken, and how far from the start URL.

/** The flag of each list of rules, by the request's field: its name, whose values are the caller's own rules. */
const flagOfRules = { include: "include", exclude: "exclude" } as const

/**
 * The names of the flags whose values are the caller's rules, which no
 * command but those that take `discoveryFlags` has, so that the parser's
 * refusals of a command line that names one quote none of its values,
 * whatever command it names.
 */
export const ruleFlagNames: ReadonlySet<string> = new Set(Object.values(flagOfRules))

/**
 * `--include` or `--exclude`, described by `description`: a path pattern,
 * repeated for several. Redacted, so that the wizard's previews of the
 * command line show `<redacted>` for each rule it prompts for, as a rule is
 * the caller's own text and is written nowhere else.
 */
const ruleFlag = (name: string, description: string) =>
  Flag.Redacted(name).pipe(Flag.atLeast(0), Flag.withDescription(description))

/** `description` with `sentence` added after a period, or `description` alone when there is no sentence. */
const withSentence = (description: string, sentence: string | undefined) =>
  sentence === undefined ? description : `${description}. ${sentence}`

/**
 * The flags of a discovery's rules, with the descriptions of `--max-depth`
 * and `--ignore-robots-txt`, which say what a URL taken is to the command,
 * listed or fetched, and so differ between a Map and a Crawl; and, for a
 * command whose start URL the rules do not judge, as a Crawl's, `start`:
 * what the rules' flags and `--scope` say of it, after their own. Their bounds
 * are the contract's: `--max-depth` takes what the request's `maxDepth`
 * takes, and the rules are left for the request's decoder to judge. A flag
 * not given leaves its field out, for the contract's default to fill, but
 * `--ignore-robots-txt`, which, as a flag that takes no value, is `false`
 * when not given, the contract's default too, and is always sent.
 */
export const discoveryFlags = (descriptions: {
  readonly maxDepth: string
  readonly ignoreRobotsTxt: string
  readonly start?: { readonly rules: string; readonly scope: string }
}) => ({
  include: ruleFlag(
    flagOfRules.include,
    withSentence(
      `A path pattern, as robots.txt writes one, matched against a URL's path and query from their start, with * for any run of characters and a final $ for the end; a URL is taken only if it matches one. Repeat it for several, at most ${maxDiscoveryRules}, each of at most ${maxDiscoveryRuleLength} characters. Without it, every URL in scope`,
      descriptions.start?.rules
    )
  ),
  exclude: ruleFlag(
    flagOfRules.exclude,
    withSentence(
      `A path pattern, as --include writes one; a URL that matches one is not taken. Repeat it for several, at most ${maxDiscoveryRules}, each of at most ${maxDiscoveryRuleLength} characters`,
      descriptions.start?.rules
    )
  ),
  maxDepth: Flag.Int("max-depth").pipe(
    Flag.withSchema(discoveryFields.maxDepth.schema),
    Flag.optional,
    Flag.withDescription(descriptions.maxDepth)
  ),
  scope: Flag.Literals("scope", DiscoveryScope.literals).pipe(
    Flag.optional,
    Flag.withDescription(
      withSentence(
        `How far from the start URL: site, every host of its registrable domain; host, its host and port; path, that host and the start URL's path and the paths below it. ${discoveryScopeByDefault} by default`,
        descriptions.start?.scope
      )
    )
  ),
  ignoreRobotsTxt: Flag.Boolean("ignore-robots-txt").pipe(
    Flag.withDefault(false),
    Flag.withDescription(descriptions.ignoreRobotsTxt)
  )
})

/** The flags of a discovery's rules as a command's handler gets them. */
type DiscoveryInput = Command.Command.Config.Infer<ReturnType<typeof discoveryFlags>>

/** A request's list of rules `name`, for its object to spread: the rules given, and no field when none was. */
const rulesWhenGiven = (name: string, rules: ReadonlyArray<Redacted.Redacted>) =>
  rules.length === 0 ? {} : { [name]: rules.map(Redacted.value) }

/**
 * The fields of a discovery's rules the command line gives, for a request's
 * object to spread: each flag given as its field, and no field for one not
 * given, but `ignoreRobotsTxt`, which is always given.
 */
export const discoveryFieldsOf = (input: DiscoveryInput) => ({
  ...rulesWhenGiven("include", input.include),
  ...rulesWhenGiven("exclude", input.exclude),
  ...fieldWhenGiven("maxDepth", input.maxDepth),
  ...fieldWhenGiven("scope", input.scope),
  ignoreRobotsTxt: input.ignoreRobotsTxt
})
