#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# run-asan.sh installs this beside an unstripped executable named NAME.real.
# It captures sanitizer output even when a caller discards standard error, and
# forwards the same standard error to a caller such as the driver's log capture.
#
# A caller may give the browser a PATH that holds none of the tools this
# wrapper runs, as the Engine's tests of a headed browser without Xvfb do, and
# the browser starts all the same. So bash is named by its path, as the runner
# image has it, and the wrapper's own tools are looked for after the caller's
# PATH; the browser gets the caller's PATH as it was. A caller that gives no
# PATH leaves bash one of its own, which it does not export, so the browser
# then gets none.
set -euo pipefail
caller_path=$PATH
tools_path=${PATH:+$PATH:}/usr/bin:/bin
PATH=$tools_path

# A caller may run the browser through a link of another name in another
# folder. The system follows the link, and Chromium finds its resources beside
# the file /proc/self/exe names, at the end of every link. The wrapper's
# neighbors are beside that file too, so it resolves its own path through
# every link.
self=$(readlink -f -- "$0")
directory=$(dirname "$self")
program=$(basename "$self")
executable=$directory/$program.real

# Locale tests copy the wrapper and link its neighbors into a private fixture.
# A local executable keeps Chromium's resource lookup in that fixture.
if [[ -L $executable ]]; then
  replacement=$(mktemp "$directory/$program.real.XXXXXX")
  rm -- "$replacement"
  ln -L -- "$executable" "$replacement" 2>/dev/null || cp --reflink=auto -- "$executable" "$replacement"
  mv -f -- "$replacement" "$executable"
fi

report_directory=$(<"$directory/asan-report-directory")
report=$(mktemp "$report_directory/$program.XXXXXX")
# A test file that crashes this browser's renderers on purpose, with DevTools'
# Page.crash, starts it with XRIO_ASAN_CRASHES_ON_PURPOSE set to the file's
# path. The capture then names the file on its first line, which
# asan_results.py reads to accept the fatal Chromium logs for Page.crash from
# this browser alone, for that file's crash case. The browser itself does not
# get the variable.
if [[ -n ${XRIO_ASAN_CRASHES_ON_PURPOSE-} ]]; then
  printf "[xrio] Page.crash crashes this browser's renderers on purpose: %s\n" \
    "$XRIO_ASAN_CRASHES_ON_PURPOSE" > "$report"
fi
unset XRIO_ASAN_CRASHES_ON_PURPOSE
# Match Chromium's sandbox-compatible offline symbolization. Leak detection
# retains Chromium's compiled default; this adds no sanitizer suppression.
export ASAN_OPTIONS=symbolize=0:handle_abort=1
export G_SLICE=always-malloc
export NSS_DISABLE_ARENA_FREE_LIST=1
export NSS_DISABLE_UNLOAD=1

# The browser gets the caller's PATH back; the copier sets its own below.
PATH=$caller_path

# Descriptor 3 carries Xrio's CDP commands and descriptor 4 carries its events,
# so this wrapper must not repurpose either. The copier runs outside the
# browser's session, closes both CDP descriptors, appends all standard error to
# the ASan report, and forwards it to the caller. If the caller stops reading,
# tee's -p keeps the report complete. Its final marker lets the run validator
# distinguish a complete capture from one interrupted before the copier ended.
#
# exec preserves the executable's process identity, signal behavior and exit
# status. -a gives the browser the path its caller ran it by, which the system
# gives this script as $0, so that a caller may tell its browser's process
# apart by that first argument, as it may a real browser's that it ran by a
# path. (A real executable run by a bare name that PATH found would see that
# name instead.) On Linux, Chromium starts the children that run its own
# executable from /proc/self/exe or the file it names, never from its first
# argument, so they are unaffected; a helper with an executable of its own,
# such as the crash handler, is started from its own file in that same folder,
# so it is unaffected too.
# The copier is a child of the browser after exec, but it cannot end
# before the browser's standard error closes; once the browser exits, init reaps
# it. The marker is written only after tee itself reports success, so a failed
# report write leaves a capture that the validator rejects as incomplete.
# shellcheck disable=SC2016
exec -a "$0" "$executable" "$@" 2> >(
  PATH=$tools_path
  exec setsid bash -c '
    exec 3>&- 4>&-
    tee --append -p "$1" >&2 &&
      printf "\n[xrio] ASan stderr kept in full\n" >>"$1"
  ' bash "$report"
)
