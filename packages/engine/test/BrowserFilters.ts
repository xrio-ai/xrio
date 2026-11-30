// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The Perl program a browser's wrapper runs as a filter on its DevTools pipe,
 * with `lines` after the part every filter shares: messages end with a NUL,
 * each is passed on at once, and `mark` creates the file its argument names.
 * The wrapper gives it the marker file as its first argument and its own
 * process ID as its second, which the browser it `exec`s into keeps.
 */
export const perlProgram = (lines: ReadonlyArray<string>) =>
  ["$/ = \"\\0\";", "$| = 1;", "sub mark { open(my $file, '>', $_[0]); close($file); }", ...lines].join("\n") + "\n"

/**
 * A filter's lines that pass on every command but the first that asks for a
 * page's frame tree, and kill the browser with SIGKILL there, by the process
 * ID the wrapper gives as the filter's second argument. Only while that
 * process is still the filter's parent, read with `getppid` right before the
 * signal: the filter is the wrapper's child, so the browser's while it runs,
 * and once the browser has ended the filter is another process's child. So an
 * ID the system has given another process since the browser ended is not
 * signalled. The browser could end, and its ID be given again, between that
 * read and the signal, the window any signal sent by a number leaves.
 */
export const killsBrowserAtFrameTree: ReadonlyArray<string> = [
  "my $killed = 0;",
  "while (my $message = <STDIN>) {",
  String.raw`  if (!$killed && $message =~ /"method":"Page\.getFrameTree"/) {`,
  "    $killed = 1;",
  "    kill 'KILL', $ARGV[1] if getppid() == $ARGV[1];",
  "    next;",
  "  }",
  "  print $message;",
  "}"
]
