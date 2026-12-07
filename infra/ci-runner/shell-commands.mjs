// SPDX-License-Identifier: AGPL-3.0-only

const shellBoundary = (character) => character === undefined || /[\s;&|()<>]/u.test(character)
const wordAt = (text, index, word) =>
  text.startsWith(word, index) && shellBoundary(text[index - 1]) && shellBoundary(text[index + word.length])
const startsCommand = (text) => /(?:^|[;&|()\n{}])\s*(?:(?:if|then|else|elif|while|until|do|!)\s+)*$/u.test(text)

// Return the end of a quote or parenthesized command, including its closer.
// Quotes inside a substitution have their own delimiters.
const shellEnd = (line, start, closer) => {
  let index = start
  while (index < line.length) {
    const character = line[index]
    if (character === closer) return index + 1
    if (closer === "esac" && wordAt(line, index, closer)) {
      const prefix = line.slice(start, index)
      if (startsCommand(prefix) || /\bin\s*$/u.test(prefix)) return index + closer.length
    }
    if (closer === "'") {
      index += 1
    } else if (character === "\\") {
      index += 2
    } else if (line.startsWith("$(", index)) {
      index = shellEnd(line, index + 2, ")")
    } else if (character === "`" || (closer !== "\"" && (character === "'" || character === "\""))) {
      index = shellEnd(line, index + 1, character)
    } else if (
      (closer === ")" || closer === "esac") && wordAt(line, index, "case") && startsCommand(line.slice(start, index))
    ) {
      // A case pattern's closing parenthesis does not end a substitution.
      index = shellEnd(line, index + "case".length, "esac")
    } else if (closer === ")" && character === "(") {
      index = shellEnd(line, index + 1, ")")
    } else {
      index += 1
    }
  }
  return line.length
}

// Keep the code a message runs, including later commands, and leave out its
// quoted prose so that mentioning a package or a script does not count.
const messageCommands = (line, start) => {
  let kept = line.slice(0, start)
  let doubleQuoted = false
  let index = start
  while (index < line.length) {
    const character = line[index]
    if (character === "\\") {
      if (!doubleQuoted) kept += line.slice(index, index + 2)
      index += 2
    } else if (!doubleQuoted && character === "'") {
      index = shellEnd(line, index + 1, "'")
      kept += " "
    } else if (character === "\"") {
      doubleQuoted = !doubleQuoted
      kept += " "
      index += 1
    } else if (line.startsWith("$(", index) || character === "`") {
      const end = character === "`" ? shellEnd(line, index + 1, character) : shellEnd(line, index + 2, ")")
      kept += line.slice(index, end)
      index = end
    } else if (!doubleQuoted && (";|".includes(character) || line.startsWith("&&", index))) {
      return kept + line.slice(index)
    } else {
      if (!doubleQuoted) kept += character
      index += 1
    }
  }
  return kept
}

// A newline inside a shell quote is part of the command's argument.
const shellLines = (text) => {
  const lines = []
  let start = 0
  let index = 0
  while (index < text.length) {
    const character = text[index]
    if (character === "'" || character === "\"" || character === "`") {
      index = shellEnd(text, index + 1, character)
      continue
    }
    if (character === "\\") {
      index += 2
      continue
    }
    if (character === "#" && (index === start || /[\s;&|()]/u.test(text[index - 1]))) {
      const newline = text.indexOf("\n", index)
      index = newline < 0 ? text.length : newline
      continue
    }
    if (character === "\n") {
      lines.push(text.slice(start, index))
      start = index + 1
    }
    index += 1
  }
  return [...lines, text.slice(start)]
}

/** Read logical command lines while omitting comments and quoted message prose. */
export const commandLines = (text, path = "") => {
  const comment = /\.(?:mjs|ts)$/u.test(path) ? /^\s*(?:\/\/|\/\*|\*)/u : /^\s*#/u
  const shell = path === "" || path.endsWith(".sh")
  const lines = shell ? shellLines(text.replace(/\\\r?\n/gu, "")) : text.split("\n")
  return lines.filter((line) => !comment.test(line)).map((line) => {
    const message = shell && /^\s*(?:echo|printf)\b/u.exec(line)
    return message ? messageCommands(line, message[0].length) : line
  })
}

/** Join logical commands for checks that search the script text. */
export const commandText = (text, path) => commandLines(text, path).join("\n")

/** Shell redirection operators in longest-first order for use in argument scans. */
export const shellRedirection = /&>>?|<<<|<<-?|>>|>\||[<>][>&]?/u
const leadingRedirection = new RegExp(`^(?:${shellRedirection.source})`, "u")

/** Yield commands at shell boundaries, including commands inside substitutions. */
export function* shellCommands(text) {
  let start = 0
  let index = 0
  let command = ""
  let doubleQuoted = false
  while (index < text.length) {
    const character = text[index]
    if (character === "\\") {
      index += 2
      continue
    }
    if (character === "'" && !doubleQuoted) {
      index = shellEnd(text, index + 1, "'")
      continue
    }
    if (character === "\"") {
      doubleQuoted = !doubleQuoted
      index += 1
      continue
    }
    if (text.startsWith("$(", index) || character === "`") {
      const body = index + (character === "`" ? 1 : 2)
      const end = shellEnd(text, body, character === "`" ? "`" : ")")
      yield* shellCommands(text.slice(body, end - 1))
      // Keep a word in the outer command to mark the computed argument.
      command += `${text.slice(start, index)}$substitution`
      start = end
      index = end
      continue
    }
    const redirection = !doubleQuoted && "<>&".includes(character) && leadingRedirection.exec(text.slice(index))?.[0]
    if (redirection) {
      index += redirection.length
      continue
    }
    const before = shellBoundary(text[index - 1])
    const group = (character === "{" || character === "}") && before && shellBoundary(text[index + 1])
    const comment = character === "#" && before
    if (!doubleQuoted && ("();&|\n".includes(character) || group || comment)) {
      command += text.slice(start, index)
      if (command.trim()) yield command
      command = ""
      const next = comment ? text.indexOf("\n", index) : index
      start = next < 0 ? text.length : next + 1
      index = start
      continue
    }
    index += 1
  }
  command += text.slice(start)
  if (command.trim()) yield command
}
