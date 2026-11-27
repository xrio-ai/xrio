// SPDX-License-Identifier: AGPL-3.0-only
import { urlSecretsLeftOut } from "@xrio/contract"
import { PlatformError } from "effect"

/** What a cut text ends with, so that a reader knows it is not whole. */
const cutMark = ` ${urlSecretsLeftOut}`

/**
 * The index in `text` of the first `#` after a `:`, a `/`, a quote or an
 * `=`, as a URL's fragment comes, a quote or an `=` starting an attribute
 * selector's value, such as `a[href='page.html#token=1']` or
 * `a[href=page.html\#token=1]`, or -1.
 */
const fragmentStart = (text: string) => {
  const before = text.search(/[:/'"=]/)
  return before === -1 ? -1 : text.indexOf("#", before)
}

/**
 * Two slashes, each `/` or `\`, with any tabs or line breaks between them, as
 * a scheme-relative URL starts in any form a parser takes, and the run of
 * them that follows.
 */
const schemeRelativeSlashes = /[/\\][\t\r\n]*[/\\][/\\\t\r\n]*/

/**
 * Where a URL's user info can start in `text`: after its first two slashes,
 * as {@link schemeRelativeSlashes} finds them, when they come before any
 * colon, as a scheme-relative URL's do; otherwise after its first colon and
 * the slashes, tabs or spaces that follow it; nothing for a text with
 * neither.
 */
const userInfoStart = (text: string): number | undefined => {
  const slashes = schemeRelativeSlashes.exec(text)
  const colon = text.indexOf(":")
  if (slashes !== null && (colon === -1 || slashes.index < colon)) return slashes.index + slashes[0].length
  if (colon === -1) return undefined
  let start = colon + 1
  while (/[/\\\t\r\n ]/.test(text.charAt(start))) start += 1
  return start
}

/**
 * `text`, a selector a caller gave, as a message holds it. A caller's text
 * can name a URL, absolute or relative, as it was written, in any form a URL
 * parser takes, a tab, `\`, a raw space or a missing `//` among them, which
 * the parser reads with its query, fragment, user name and password. So:
 * - everything from its first `?` goes, which a CSS selector gives no meaning
 *   outside a quoted value, and from its first `#` after a `:`, a `/`, a
 *   quote or an `=`, as a URL's fragment comes, so that `#more` and
 *   `div#main > a` stay whole, and `[data-x='a'] #main` loses its id;
 * - in what is left, everything between where a URL's user info can start
 *   and the last `@` goes, whatever lies between, another URL included: the
 *   first two slashes, `/` or `\` with any tabs or line breaks between them,
 *   when they come before any colon, as a scheme-relative URL's do;
 *   otherwise the first colon, with the slashes, tabs or spaces after it.
 *
 * So it errs toward cutting: `a[href='https:\t//reader:pw@x.test/p?token=1']`
 * gives `a[href='https:\t//x.test/p [cut: ...]`, without the `']` after the
 * query, and with two URLs in a text, all between the first one's user info
 * and the second one's `@` goes. A cut text ends with a mark that says so.
 * What it cannot cut: a `#` with no `:`, `/`, quote or `=` before it, such as
 * `page.html#token=1` written as a selector, which it cannot tell from an id
 * selector, and so a reference that is only a fragment, unquoted. Every
 * other text a caller gives, which is no selector, is cut from any `#`
 * instead ({@link withoutPlainTextSecrets}).
 *
 * A selector may write any character as a CSS escape, a `\` and its code in
 * hexadecimal, as `\23` or `\000023` for `#`, `\3f` for `?` and `\40` for
 * `@`, which then cannot be found by its character. So a selector that holds
 * one is cut from where a URL's user info can start before it, or else from
 * the escape.
 */
export const withoutSecrets = (text: string): string => cut(text, fragmentStart(text), escapeStart(text))

/**
 * Where a selector's cut starts for its first CSS escape in hexadecimal, as
 * {@link withoutSecrets} reads it: where a URL's user info can start before
 * the escape, or else the escape itself; or -1 for a selector that holds
 * none.
 */
const escapeStart = (text: string) => {
  const escape = text.search(/\\[0-9A-Fa-f]/)
  if (escape === -1) return -1
  return userInfoStart(text.slice(0, escape)) ?? escape
}

/**
 * `text`, a caller's text that is no selector, such as the text a wait waits
 * for, an action or a path, as a message holds it: as
 * {@link withoutSecrets} gives a caller's text, but from its first `#`
 * wherever it stands, since a plain text is not a selector, whose `#` may
 * start an id, and `page.html#token=1` in it may name a URL's fragment.
 */
export const withoutPlainTextSecrets = (text: string): string => cut(text, text.indexOf("#"))

/**
 * `target`, a request's target as a caller wrote it, such as an HTTP
 * request's path, `//reader:pw@host/p`, or a `CONNECT`'s authority,
 * `reader:pw@host:443`, as a message or an attribute holds it: everything
 * from its first `?` or `#` goes, then, in what is left, everything up to
 * its last `@`, where user info ends in any form, a user name read as a
 * scheme included; ending with the mark when anything was cut. A `@` in a
 * path loses what comes before it too. A user info that holds a raw `?` or
 * `#`, which no URL parser writes, keeps what comes before that `?` or `#`.
 */
export const withoutTargetSecrets = (target: string): string => {
  // The query and fragment go first, since an `@` in them, as in `?email=a@b.example`, is no user info's end.
  const secretsStart = target.search(/[?#]/)
  const beforeSecrets = secretsStart === -1 ? target : target.slice(0, secretsStart)
  const kept = beforeSecrets.slice(beforeSecrets.lastIndexOf("@") + 1)
  return kept === target ? target : kept + cutMark
}

/**
 * `text` without everything from its first `?` or the first of `startsAt`,
 * each an index in it where a cut starts, or -1 for none, and without user
 * info in what is left; ending, when anything was cut, with a mark that
 * says so.
 */
const cut = (text: string, ...startsAt: ReadonlyArray<number>) => {
  const cuts = [text.indexOf("?"), ...startsAt].filter((at) => at !== -1)
  const kept = cuts.length === 0 ? text : text.slice(0, Math.min(...cuts))
  const at = kept.lastIndexOf("@")
  const hostStart = userInfoStart(kept)
  const cleaned = hostStart === undefined || at < hostStart ? kept : kept.slice(0, hostStart) + kept.slice(at + 1)
  return cleaned === text ? text : cleaned + cutMark
}

/**
 * `error`, the file system's failure on `path`, a path a caller gave: as it
 * is, when the path holds nothing {@link withoutPlainTextSecrets} would cut,
 * since then the message the system wrote holds nothing of the path to cut
 * either; otherwise with its path and description cut, and without its
 * cause, whose message repeats them.
 */
export const withoutPathSecrets = (
  error: PlatformError.PlatformError,
  path: string
): PlatformError.PlatformError => {
  if (withoutPlainTextSecrets(path) === path) return error
  const { reason } = error
  const description = reason.description === undefined ? undefined : withoutPlainTextSecrets(reason.description)
  if (reason._tag === "BadArgument") {
    return PlatformError.badArgument({ module: reason.module, method: reason.method, description })
  }
  return PlatformError.systemError({
    _tag: reason._tag,
    module: reason.module,
    method: reason.method,
    description,
    syscall: reason.syscall,
    pathOrDescriptor: typeof reason.pathOrDescriptor === "string"
      ? withoutPlainTextSecrets(reason.pathOrDescriptor)
      : reason.pathOrDescriptor
  })
}
