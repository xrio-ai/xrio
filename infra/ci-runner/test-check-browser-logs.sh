#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks check-browser-logs.sh against stderr files in the forms Chromium
# writes them: a passing browser's errors pass, and each kind of native fatal
# assertion fails, whatever the tests that ran beside it did. Then checks that
# check-dcheck-browser-logs.sh requires the suites whose steps ran.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
script=check-browser-logs.sh
check() { bash "$here/$script" "$@" >"$work/check.log" 2>&1; }
pass() {
  if ! check "$@"; then
    cat "$work/check.log" >&2
    echo "Unexpected failure: $*" >&2
    exit 1
  fi
}
fail() {
  local expected=$1
  shift
  if check "$@"; then
    echo "Unexpected success: $*" >&2
    exit 1
  fi
  grep -qF -- "$expected" "$work/check.log" || {
    cat "$work/check.log" >&2
    exit 1
  }
}
# What a browser that passes prints: errors, warnings and a renderer that a
# test ended on purpose.
clean() {
  rm -rf "$work/logs"
  mkdir "$work/logs"
  cat >"$work/logs/persona-1.log" <<'EOF'
[74:91:1009/214643.185121:ERROR:dbus/bus.cc:405] Failed to connect to the bus: Could not parse server address: Unknown address type (examples of valid types are "tcp" and on UNIX "unix")
(process:74): GLib-GIO-CRITICAL **: 21:46:43.431: g_settings_schema_source_lookup: assertion 'source != NULL' failed
[3946095:1:1009/213959.498079:ERROR:third_party/blink/common/chrome_debug_urls.cc:177] Intentionally terminating current process because user navigated to chrome://kill/
EOF
  cp "$work/logs/persona-1.log" "$work/logs/parity-1.log"
}
# Ends each file as a launcher does once it has kept all of a browser's stderr.
finish() {
  local log
  for log in "$work/logs"/*.log; do
    printf '\n[xrio] stderr kept in full\n' >>"$log"
  done
}

clean
finish
pass "$work/logs" persona parity

# A renderer's failed DCHECK, after which a test can still pass.
clean
cat >>"$work/logs/persona-1.log" <<'EOF'
[3946095:1:1009/213959.498153:FATAL:third_party/blink/common/chrome_debug_urls.cc:257] DCHECK failed: false. Intentional DCHECK.
#0 0x557f62d2e732 (/opt/xrio/builds/2a906e73043cda8a/chrome+0x10ad2731)
EOF
finish
fail "persona-1.log:4:[3946095:1:1009/213959.498153:FATAL:third_party/blink/common/chrome_debug_urls.cc:257] DCHECK failed" \
  "$work/logs" persona parity

# A failed CHECK in another process.
clean
echo "[2201:2201:1009/213959.600000:FATAL:gpu/ipc/service/gpu_init.cc:512] Check failed: false." >>"$work/logs/parity-1.log"
finish
fail "Check failed" "$work/logs" persona parity

# The dangling-pointer check while the browser shuts down, which prints no FATAL line.
clean
cat >>"$work/logs/parity-1.log" <<'EOF'
[74:91:1009/214644.667262:ERROR:base/allocator/partition_alloc_support.cc:651]
[DanglingPtr](1/3) A raw_ptr/raw_ref is dangling.
EOF
finish
fail "[DanglingPtr](1/3) A raw_ptr/raw_ref is dangling." "$work/logs" persona parity

# A DCHECK logged below FATAL, as a build with configurable DCHECKs logs it.
clean
echo "[3946095:1:1009/213959.498153:ERROR:third_party/blink/common/chrome_debug_urls.cc:257] DCHECK failed: false." >>"$work/logs/persona-1.log"
finish
fail "DCHECK failed" "$work/logs" persona parity

# No stderr kept at all, as when a launcher ignores it.
rm -rf "$work/logs"
mkdir "$work/logs"
fail "No browser stderr" "$work/logs" persona

# A suite whose launcher kept none, beside one that did.
clean
finish
rm "$work/logs/parity-1.log"
fail "No parity browser stderr" "$work/logs" persona parity

# A file a launcher could not finish, as when the disk filled: its last line is
# a browser's own.
clean
finish
cp "$work/logs/persona-1.log" "$work/logs/persona-2.log"
echo "[74:91:1009/214700.000000:ERROR:dbus/bus.cc:405] Failed to connect to the bus" >>"$work/logs/persona-2.log"
fail "persona-2.log does not end with" "$work/logs" persona parity

# A file a launcher ended as incomplete.
clean
finish
printf '\n[xrio] stderr incomplete: a write failed: No space left on device\n' >>"$work/logs/parity-1.log"
fail "may be missing lines: [xrio] stderr incomplete: a write failed" "$work/logs" persona parity

# An empty file.
clean
finish
: >"$work/logs/persona-3.log"
fail "persona-3.log does not end with" "$work/logs" persona parity

# The dcheck job's step, given how the parity and Persona steps ended.
script=check-dcheck-browser-logs.sh

# Both suites ran, passing or failing: both must have kept stderr.
for persona in success failure; do
  clean
  finish
  pass "$work/logs" success "$persona"
  rm "$work/logs/persona-1.log"
  fail "No persona browser stderr" "$work/logs" success "$persona"
done

# The parity suite failed, so the Persona suite was skipped: the parity
# browsers are still checked, and no Persona file is asked for.
clean
finish
rm "$work/logs/persona-1.log"
pass "$work/logs" failure skipped
clean
finish
rm "$work/logs/parity-1.log"
fail "No parity browser stderr" "$work/logs" failure skipped
clean
echo "[2201:2201:1009/213959.600000:FATAL:gpu/ipc/service/gpu_init.cc:512] Check failed: false." >>"$work/logs/parity-1.log"
finish
rm "$work/logs/persona-1.log"
fail "Check failed" "$work/logs" failure skipped

# Neither ran, as after an earlier step failed: nothing to check.
rm -rf "$work/logs"
mkdir "$work/logs"
pass "$work/logs" skipped skipped
fail "usage:" "$work/logs" failure

# The job gives the script both steps' outcomes.
# shellcheck disable=SC2016 # The workflow's own text, which no shell here expands.
grep -qF 'run: bash infra/ci-runner/check-dcheck-browser-logs.sh "$XRIO_BROWSER_LOG_DIR" "$PARITY" "$PERSONA"' \
  "$here/../../.github/workflows/ci.yml" || {
  echo "The dcheck job does not check its browsers' stderr with check-dcheck-browser-logs.sh" >&2
  exit 1
}

echo "check-browser-logs.sh and check-dcheck-browser-logs.sh: every case behaved"
