# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=bash
# Sourced by tests that put the GitHub stand-ins on PATH. Each test supplies
# its own run and fail functions and keeps the command's output in work.
# shellcheck disable=SC2154 # work and token are supplied by the test

passes() { # <case> [<run arguments>...]
  run "${@:2}" || {
    cat "$work/stderr" >&2
    fail "Refused: $1"
  }
}

refused() { # <expected error> <case> [<run arguments>...]
  if run "${@:3}"; then fail "Not refused: $2"; fi
  said "$1" "$2"
}

said() { # <expected error> <case>
  grep -qF -- "$1" "$work/stderr" || {
    cat "$work/stderr" >&2
    fail "Refused without saying \"$1\": $2"
  }
}

refused_args() { # <script> <expected error> <case> [<script arguments>...]
  if GITHUB_TOKEN=${TOKEN-$token} bash "$1" "${@:4}" 2>"$work/stderr"; then
    fail "Not refused: $3"
  fi
  said "$2" "$3"
}

# The test token may reach curl and gh on standard input or in the
# environment, without reaching an argument or the command's output.
token_kept() { # <case> [<other argument logs>...]
  if grep -sqF -- "$token" "$work/log/calls" "${@:2}"; then fail "The token was an argument: $1"; fi
  if grep -sqF -- "$token" "$work/stdout" "$work/stderr"; then fail "The token was printed: $1"; fi
}

authorization_read() { # <case>
  local calls
  calls=$(grep -c '^--$' "$work/log/calls")
  [[ $(grep -cFx -- "Authorization: Bearer $token" "$work/log/input") -eq $calls ]] ||
    fail "Not every call read the token's header from its standard input: $1"
}
