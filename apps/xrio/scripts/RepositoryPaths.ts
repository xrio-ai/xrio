// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Finds what the packed `xrio` package tells a user that names a path of the
 * repository it is built from, such as a script's path: a user who
 * installed the package has no such path, so a message that names one tells
 * them nothing they can run (`infra/packages/check-command.sh`).
 *
 * In the package's code it reads the strings the code holds, its string
 * literals and the parts of its template literals, as written and with their
 * escapes read, and not its comments, which the bundle keeps and where a path
 * tells a reader of the code where it came from. What it cannot see is a path
 * built at run time from parts.
 */
import { Result } from "effect"
import { posix } from "node:path"
import { parseSync, Visitor } from "rolldown/utils"

/** The paths a text may not name, from the repository's files (`repositoryPaths`). */
export interface RepositoryPaths {
  /** Each file in a folder, and each of its folders of two parts or more, as `packages/engine`. */
  readonly nested: ReadonlySet<string>
  /**
   * Each file and folder at the top, as `pnpm-workspace.yaml` or `packages`,
   * named only where a text writes it from the checkout's root, as
   * `./pnpm-workspace.yaml`, since alone each is a word a message may hold for
   * another reason.
   */
  readonly top: ReadonlySet<string>
}

/**
 * The paths a text may not name, from `tracked`, the repository's files as
 * `git ls-files` gives them. At the top, a name of `own`, what the packed
 * package holds at its own top, is left out: written so, as the code's
 * `../package.json`, it names the package's own file.
 */
export const repositoryPaths = (tracked: ReadonlyArray<string>, own: ReadonlySet<string>): RepositoryPaths => {
  const nested = new Set<string>()
  const top = new Set<string>()
  for (const file of tracked) {
    const parts = file.split("/")
    const first = parts[0] ?? file
    if (!own.has(first)) top.add(first)
    for (let end = 2; end <= parts.length; end++) nested.add(parts.slice(0, end).join("/"))
  }
  return { nested, top }
}

/** A run of path characters with at least one `/` in it, as a message would write a path, `//` too. */
const pathLike = /[\w.@+-]+(?:\/+[\w.@+-]+)+/gu

/** `part` without a sentence's full stop or a comma after it. */
const trimmed = (part: string) => part.replace(/[.,]+$/u, "")

/**
 * The paths of `paths` that `text` names, each once. Its `\` are read as
 * `/`, so that a path written for Windows is found too. Each run of path
 * characters is read as Node's `path.posix.normalize` resolves it, so that
 * `packages//engine`, `packages/./engine` and `packages/x/../engine` all name
 * `packages/engine`. Within the run so read, a path is found from any `/`, so
 * that one written after `../../`, or followed by more of a path, or by a full
 * stop that ends a sentence, is found; and a file or folder at the top where
 * the run resolves to it from something written before it, as `./`, `../` or
 * `packages/../` is. A path is left out where a longer path found holds it, as
 * `packages/engine` where the text names a file in it. Every path of two
 * parts or more in `paths` has its folders there too, so the search from each
 * `/` ends at the first longer run that is none of them, and the work grows
 * with the text's length and its longest path. The run is resolved whole and
 * not each part of it apart, since a `..` further on can take a part of a
 * path that is none of `paths` away again, which would leave the search no
 * place to end. So `apps/xrio/../pnpm-workspace.yaml` is read as the path it
 * resolves to, `apps/pnpm-workspace.yaml`, which names no file at the top.
 */
export const pathsIn = (text: string, paths: RepositoryPaths): ReadonlyArray<string> => {
  const found = new Set<string>()
  for (const [run] of text.replaceAll("\\", "/").matchAll(pathLike)) {
    const parts = posix.normalize(run).split("/")
    // A run resolves from its own start, so only its first part past any `..` can be at the checkout's root.
    const first = parts.find((part) => part !== "..") ?? ""
    if (paths.top.has(trimmed(first)) && !run.startsWith(`${first}/`)) found.add(trimmed(first))
    for (let start = 0; start < parts.length - 1; start++) {
      for (let end = start + 2; end <= parts.length; end++) {
        const candidate = parts.slice(start, end).join("/")
        if (paths.nested.has(candidate)) {
          found.add(candidate)
          continue
        }
        if (paths.nested.has(trimmed(candidate))) found.add(trimmed(candidate))
        break
      }
    }
  }
  return [...found].filter((path) => ![...found].some((other) => other !== path && `/${other}/`.includes(`/${path}/`)))
}

/** A string of the code that names a path of the repository. */
export interface Named {
  /** The path it names. */
  readonly path: string
  /** The string, as the code holds it. */
  readonly text: string
}

/**
 * The strings of `source`, a module of JavaScript, that name a path of
 * `paths` (`pathsIn`), each with the path it names; or, where `source` is not
 * JavaScript that parses, the parser's reasons. A template's text as written
 * keeps its escapes, so its `\n` reads as a separator, and `browser\ntools`
 * names `browser/tools`: the check then fails on a string that names no path,
 * and says which, rather than pass one that does.
 */
export const namedIn = (source: string, paths: RepositoryPaths): Result.Result<ReadonlyArray<Named>, string> => {
  const parsed = parseSync("module.js", source, { sourceType: "module" })
  const errors = parsed.errors.filter((error) => error.severity === "Error")
  if (errors.length > 0) return Result.fail(errors.map((error) => error.message).join("; "))
  const strings: Array<string> = []
  new Visitor({
    Literal: (node) => {
      if (typeof node.value === "string") strings.push(node.value)
    },
    // A template's part, both as written and with its escapes read: a tag such as `String.raw` prints it as
    // written, so that `packages\engine` there is a path, which reading its escapes would hide.
    TemplateElement: (node) => {
      strings.push(node.value.raw)
      if (node.value.cooked !== null && node.value.cooked !== node.value.raw) strings.push(node.value.cooked)
    }
  }).visit(parsed.program)
  return Result.succeed(strings.flatMap((text) => pathsIn(text, paths).map((path) => ({ path, text }))))
}
