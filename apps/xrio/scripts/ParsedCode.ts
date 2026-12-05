// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Reads JavaScript or TypeScript with the bundler's parser, for the build's
 * checks that read what a module holds: its strings (`RepositoryPaths`) or
 * its comments (`ThirdPartyNotices`).
 */
import { Result } from "effect"
import { type ParseResult, type ParserOptions, parseSync } from "rolldown/utils"

/**
 * `text` as the parser reads it, the language and kind of module taken from
 * the name of `file` unless `options` says otherwise; or, where it holds an
 * error, the parser's reasons, joined. What the parser only warns of reads.
 */
export const parsedCode = (
  file: string,
  text: string,
  options?: ParserOptions
): Result.Result<ParseResult, string> => {
  const parsed = parseSync(file, text, options)
  const errors = parsed.errors.filter((error) => error.severity === "Error")
  return errors.length > 0 ? Result.fail(errors.map((error) => error.message).join("; ")) : Result.succeed(parsed)
}
